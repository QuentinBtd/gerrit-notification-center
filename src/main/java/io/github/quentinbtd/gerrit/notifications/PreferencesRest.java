package io.github.quentinbtd.gerrit.notifications;

import com.google.gerrit.entities.Account;
import com.google.gerrit.extensions.restapi.*;
import com.google.gerrit.index.query.QueryParseException;
import com.google.gerrit.server.CurrentUser;
import com.google.gerrit.server.account.AccountCache;
import com.google.gerrit.server.account.AccountResolver;
import com.google.gerrit.server.account.AccountResource;
import com.google.inject.*;
import java.util.*;

/** GET/PUT /accounts/self/notification-center~preferences (own account only). */
public final class PreferencesRest {
  static final int MAX_SUBSCRIPTIONS = 50, MAX_QUERY = 2048, MAX_MUTES = 100, MAX_PROJECT = 1024;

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

    @Inject
    Get(
        Provider<CurrentUser> user,
        NotificationStore store,
        Settings settings,
        AccountCache accounts) {
      this.user = user;
      this.store = store;
      this.settings = settings;
      this.accounts = accounts;
    }

    @Override
    public Response<?> apply(AccountResource r) throws Exception {
      int account = GetNotifications.account(user.get(), r);
      if (!settings.enabled) throw new ResourceConflictException("notification-center disabled");
      var prefs = store.preferences(account);
      // Usernames read better than IDs; either one resolves again on the next PUT.
      prefs.mutes.accounts =
          prefs.mutes.accounts.stream()
              .map(id ->
                  accounts
                      .get(Account.id(Integer.parseInt(id)))
                      .flatMap(s -> s.userName())
                      .orElse(id))
              .toList();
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
      var mutes = in.mutes == null ? new Preferences.Mutes() : in.mutes;
      in.mutes = mutes;
      mutes.types = cleaned(mutes.types, "types");
      if (!EventRouter.TYPES.containsAll(mutes.types))
        throw new BadRequestException("invalid blocked types");
      mutes.projects = cleaned(mutes.projects, "projects");
      for (String p : mutes.projects)
        if (p.length() > MAX_PROJECT) throw new BadRequestException("project name too long");
      List<String> ids = new ArrayList<>();
      for (String a : cleaned(mutes.accounts, "accounts")) {
        try {
          ids.add(Integer.toString(resolver.resolve(a).asUnique().account().id().get()));
        } catch (UnprocessableEntityException e) { // unknown, ambiguous or not visible
          throw new BadRequestException("unknown account \"" + a + "\"");
        }
      }
      mutes.accounts = ids;
      store.savePreferences(account, in);
      return get.apply(r);
    }
  }
}
