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
    private final AccountControl.Factory control;

    @Inject
    Get(
        Provider<CurrentUser> user,
        NotificationStore store,
        Settings settings,
        AccountCache accounts,
        AccountControl.Factory control) {
      this.user = user;
      this.store = store;
      this.settings = settings;
      this.accounts = accounts;
      this.control = control;
    }

    @Override
    public Response<?> apply(AccountResource r) throws Exception {
      int account = GetNotifications.account(user.get(), r);
      if (!settings.enabled) throw new ResourceConflictException("notification-center disabled");
      var prefs = store.preferences(account);
      var visible = control.get();
      prefs.mutes.names = new TreeMap<>();
      for (String id : prefs.mutes.accounts)
        prefs.mutes.names.put(
            id,
            accounts
                .get(Account.id(Integer.parseInt(id)))
                .filter(visible::canSee)
                .flatMap(s -> s.userName())
                // A digits-only label would read as another account's ID in the form.
                .filter(n -> !n.chars().allMatch(Character::isDigit))
                .orElse(id));
      return Response.ok(prefs);
    }
  }

  public static final class Put implements RestModifyView<AccountResource, Preferences> {
    private final Provider<CurrentUser> user;
    private final NotificationStore store;
    private final Settings settings;
    private final Watchers watchers;
    private final AccountResolver resolver;
    private final Get get;

    @Inject
    Put(
        Provider<CurrentUser> user,
        NotificationStore store,
        Settings settings,
        Watchers watchers,
        AccountResolver resolver,
        Get get) {
      this.user = user;
      this.store = store;
      this.settings = settings;
      this.watchers = watchers;
      this.resolver = resolver;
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
      Set<String> ids = new TreeSet<>();
      for (String a : cleaned(mutes.accounts, "accounts")) {
        // A saved ID stays even once its account is inactive or hidden from the caller.
        if (stored.accounts.contains(a)) {
          ids.add(a);
          continue;
        }
        if (a.length() > MAX_ACCOUNT) throw new BadRequestException("account reference too long");
        // "Name <email>" matches secondary emails without Gerrit's visibility check.
        if (a.contains("<") || a.contains(">"))
          throw new BadRequestException("use a username or a plain email, not \"Name <email>\"");
        Account found;
        try {
          found = resolver.resolveExact(a).asUnique().account(); // no full-name fallback
        } catch (UnprocessableEntityException e) { // unknown, ambiguous or not visible
          found = null;
        }
        // An ID lookup skips Gerrit's inactive filter, and digits that are not that ID would fall
        // back to a numeric username.
        if (found == null
            || !found.isActive()
            || (a.chars().allMatch(Character::isDigit)
                && !Integer.toString(found.id().get()).equals(a)))
          throw new BadRequestException("unknown account \"" + a + "\"");
        ids.add(Integer.toString(found.id().get()));
      }
      mutes.accounts = new ArrayList<>(ids);
    }
  }
}
