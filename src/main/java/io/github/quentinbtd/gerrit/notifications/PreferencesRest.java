package io.github.quentinbtd.gerrit.notifications;

import com.google.gerrit.entities.Account;
import com.google.gerrit.extensions.restapi.*;
import com.google.gerrit.index.query.QueryParseException;
import com.google.gerrit.server.CurrentUser;
import com.google.gerrit.server.account.AccountCache;
import com.google.gerrit.server.account.AccountControl;
import com.google.gerrit.server.account.AccountResolver;
import com.google.gerrit.server.account.AccountResource;
import com.google.inject.*;
import java.util.*;

/** GET/PUT /accounts/self/notification-center~preferences (own account only). */
public final class PreferencesRest {
  static final int MAX_SUBSCRIPTIONS = 50,
      MAX_QUERY = 2048,
      MAX_MUTES = 100,
      MAX_PROJECT = 1024,
      MAX_ACCOUNT = 255;

  private PreferencesRest() {}

  /** Trimmed, blank-free, de-duplicated and bounded. */
  private static List<String> cleaned(List<String> items, String what) throws BadRequestException {
    if (items == null) return new ArrayList<>();
    if (items.size() > MAX_MUTES)
      throw new BadRequestException("at most " + MAX_MUTES + " blocked " + what);
    var set = new TreeSet<String>();
    for (String i : items) if (i != null && !i.isBlank()) set.add(i.trim());
    return new ArrayList<>(set);
  }

  public static final class Get implements RestReadView<AccountResource> {
    private final Provider<CurrentUser> user;
    private final NotificationStore store;
    private final Settings settings;
    private final AccountCache accounts;
    private final AccountResolver resolver;

    @Inject
    Get(
        Provider<CurrentUser> user,
        NotificationStore store,
        Settings settings,
        AccountCache accounts,
        AccountResolver resolver) {
      this.user = user;
      this.store = store;
      this.settings = settings;
      this.accounts = accounts;
      this.resolver = resolver;
    }

    /**
     * The username only while it still resolves to this account for the caller (active, visible);
     * otherwise the stored ID, which PUT keeps as is.
     */
    private String display(String id) throws Exception {
      var name = accounts.get(Account.id(Integer.parseInt(id))).flatMap(s -> s.userName());
      if (name.isEmpty()) return id;
      try {
        return Integer.toString(resolver.resolve(name.get()).asUnique().account().id().get())
                .equals(id)
            ? name.get()
            : id;
      } catch (UnprocessableEntityException e) {
        return id;
      }
    }

    @Override
    public Response<?> apply(AccountResource r) throws Exception {
      int account = GetNotifications.account(user.get(), r);
      if (!settings.enabled) throw new ResourceConflictException("notification-center disabled");
      var prefs = store.preferences(account);
      List<String> shown = new ArrayList<>();
      for (String id : prefs.mutes.accounts) shown.add(display(id));
      prefs.mutes.accounts = shown;
      return Response.ok(prefs);
    }
  }

  public static final class Put implements RestModifyView<AccountResource, Preferences> {
    private final Provider<CurrentUser> user;
    private final NotificationStore store;
    private final Settings settings;
    private final Watchers watchers;
    private final AccountResolver resolver;
    private final AccountCache accounts;
    private final AccountControl.Factory control;
    private final Get get;

    @Inject
    Put(
        Provider<CurrentUser> user,
        NotificationStore store,
        Settings settings,
        Watchers watchers,
        AccountResolver resolver,
        AccountCache accounts,
        AccountControl.Factory control,
        Get get) {
      this.user = user;
      this.store = store;
      this.settings = settings;
      this.watchers = watchers;
      this.resolver = resolver;
      this.accounts = accounts;
      this.control = control;
      this.get = get;
    }

    @Override
    public Response<?> apply(AccountResource r, Preferences in) throws Exception {
      int account = GetNotifications.account(user.get(), r);
      if (!settings.enabled) throw new ResourceConflictException("notification-center disabled");
      if (in == null) throw new BadRequestException("preferences required");
      if (in.bell == null) in.bell = "dropdown";
      if (!Preferences.BELL.contains(in.bell)) throw new BadRequestException("invalid bell");
      if (in.subscriptions == null) in.subscriptions = new ArrayList<>();
      if (in.subscriptions.size() > MAX_SUBSCRIPTIONS)
        throw new BadRequestException("at most " + MAX_SUBSCRIPTIONS + " subscriptions");
      for (var sub : in.subscriptions) {
        if (sub == null || sub.query == null || sub.query.isBlank())
          throw new BadRequestException("subscription query required");
        sub.query = sub.query.trim();
        if (sub.query.length() > MAX_QUERY) throw new BadRequestException("query too long");
        if (sub.types == null
            || sub.types.isEmpty()
            || sub.types.contains(null) // before containsAll: Set.of() throws on null
            || !Preferences.SUBSCRIBABLE.containsAll(sub.types))
          throw new BadRequestException("invalid subscription types");
        sub.types = List.copyOf(new TreeSet<>(sub.types));
        try {
          watchers.validate(account, sub.query);
        } catch (QueryParseException e) {
          throw new BadRequestException("invalid query \"" + sub.query + "\": " + e.getMessage());
        }
      }
      if (in.mutes != null) validate(account, in.mutes);
      store.savePreferences(account, in);
      return get.apply(r);
    }

    private void validate(int account, Preferences.Mutes mutes) throws Exception {
      var stored = store.mutes(account);
      mutes.types = cleaned(mutes.types, "types");
      if (!EventRouter.TYPES.containsAll(mutes.types))
        throw new BadRequestException("invalid blocked types");
      mutes.projects = cleaned(mutes.projects, "projects");
      for (String p : mutes.projects)
        if (p.length() > MAX_PROJECT) throw new BadRequestException("project name too long");
        else if (p.indexOf('*') >= 0 && p.indexOf('*') < p.length() - 1)
          throw new BadRequestException("\"*\" is only allowed at the end of a project");
      // A saved account stays by ID even once inactive or hidden, and by the username a form
      // loaded earlier while the caller can still see it (e.g. a deactivated bot). Digits are
      // always an ID, never a username alias.
      Map<String, String> saved = new HashMap<>();
      var visible = control.get();
      for (String id : stored.accounts) {
        saved.put(id, id);
        var state = accounts.get(Account.id(Integer.parseInt(id)));
        if (state.isPresent() && visible.canSee(state.get()))
          state
              .get()
              .userName()
              .filter(n -> !n.chars().allMatch(Character::isDigit))
              .ifPresent(n -> saved.putIfAbsent(n, id));
      }
      Set<String> ids = new TreeSet<>();
      for (String a : cleaned(mutes.accounts, "accounts")) {
        if (saved.containsKey(a)) {
          ids.add(saved.get(a));
          continue;
        }
        if (a.length() > MAX_ACCOUNT) throw new BadRequestException("account reference too long");
        // "Name <email>" matches secondary emails without Gerrit's visibility check.
        if (a.contains("<") || a.contains(">"))
          throw new BadRequestException("use a username or a plain email, not \"Name <email>\"");
        Account found;
        try {
          found = resolver.resolve(a).asUnique().account();
        } catch (UnprocessableEntityException e) { // unknown, ambiguous or not visible
          found = null;
        }
        // An ID lookup skips Gerrit's inactive filter.
        if (found == null || !found.isActive())
          throw new BadRequestException("unknown account \"" + a + "\"");
        ids.add(Integer.toString(found.id().get()));
      }
      mutes.accounts = new ArrayList<>(ids);
    }
  }
}
