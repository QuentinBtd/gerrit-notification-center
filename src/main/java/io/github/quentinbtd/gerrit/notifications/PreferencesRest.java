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
      MAX_BLOCKS = 50,
      MAX_ACCOUNTS = 100,
      MAX_ACCOUNT = 255;

  private PreferencesRest() {}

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
      for (var rule : prefs.blocks) {
        rule.names = new TreeMap<>();
        for (String id : rule.accounts)
          rule.names.put(
              id,
              accounts
                  .get(Account.id(Integer.parseInt(id)))
                  .filter(visible::canSee)
                  .flatMap(s -> s.userName())
                  // A digits-only label would read as another account's ID in the form.
                  .filter(n -> !n.chars().allMatch(Character::isDigit))
                  .orElse(id));
      }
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
      if (in.blocks != null) validate(account, in.blocks);
      store.savePreferences(account, in);
      return get.apply(r);
    }

    private void validate(int account, List<Preferences.Block> blocks) throws Exception {
      if (blocks.size() > MAX_BLOCKS)
        throw new BadRequestException("at most " + MAX_BLOCKS + " block rules");
      Set<String> saved = new HashSet<>();
      for (var rule : store.blocks(account)) saved.addAll(rule.accounts);
      for (var rule : blocks) {
        if (rule == null) throw new BadRequestException("block rule required");
        rule.names = null;
        rule.query = rule.query == null ? "" : rule.query.trim();
        if (rule.query.length() > MAX_QUERY) throw new BadRequestException("query too long");
        if (!rule.query.isEmpty())
          try {
            watchers.validate(account, rule.query);
          } catch (QueryParseException e) {
            throw new BadRequestException(
                "invalid query \"" + rule.query + "\": " + e.getMessage());
          }
        // At least one type: an empty new rule must not block everything.
        if (rule.types == null
            || rule.types.isEmpty()
            || rule.types.contains(null) // before containsAll: Set.of() throws on null
            || !EventRouter.TYPES.containsAll(rule.types))
          throw new BadRequestException("each block rule needs at least one valid type");
        rule.types = List.copyOf(new TreeSet<>(rule.types));
        rule.accounts = accounts(rule.accounts, saved);
      }
    }

    private List<String> accounts(List<String> refs, Set<String> saved) throws Exception {
      if (refs == null) return new ArrayList<>();
      if (refs.size() > MAX_ACCOUNTS)
        throw new BadRequestException("at most " + MAX_ACCOUNTS + " accounts per rule");
      Set<String> ids = new TreeSet<>();
      for (String ref : refs) {
        // Dropping it would leave an empty list, which means "any author".
        if (ref == null || ref.isBlank()) throw new BadRequestException("blank account");
        String a = ref.trim();
        // A saved ID stays even once its account is inactive or hidden from the caller.
        if (saved.contains(a)) {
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
      return new ArrayList<>(ids);
    }
  }
}
