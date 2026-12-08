package io.github.quentinbtd.gerrit.notifications;

import java.util.*;

/** Per-account delivery channels and change-query subscriptions. Also the REST body. */
public final class Preferences {
  /** Event types a subscription (or a native Gerrit watch) can follow. */
  public static final Set<String> SUBSCRIBABLE =
      Set.of("NEW_CHANGE", "PATCHSET", "COMMENT", "MERGED", "ABANDONED");

  public static final class Subscription {
    public String query;
    public List<String> types = new ArrayList<>();

    public Subscription() {}

    public Subscription(String query, List<String> types) {
      this.query = query;
      this.types = types;
    }
  }

  /** On by default: the plugin is the site's mailer once Gerrit's own email is off. */
  public boolean email = true;

  public boolean browser;

  /** What the header bell opens. */
  public static final Set<String> BELL = Set.of("dropdown", "drawer", "page");

  public String bell = "dropdown";

  public List<Subscription> subscriptions = new ArrayList<>();

  /** Blocks matching alerts before they are stored; every condition set on a rule must hold. */
  public static final class Block {
    /** Change search query the change must match; blank matches any change. */
    public String query = "";

    public List<String> types = new ArrayList<>();

    /** Author account IDs; empty means anyone. A PUT also accepts a username or plain email. */
    public List<String> accounts = new ArrayList<>();

    /** Output only: account ID to its label, the username while the caller can see it. */
    public Map<String, String> names;

    public Block() {}

    public Block(String query, List<String> types, List<String> accounts) {
      this.query = query;
      this.types = types;
      this.accounts = accounts;
    }

    /** {@code matches} evaluates the query; only called when the cheaper conditions hold. */
    public boolean blocks(String type, int actor, java.util.function.Predicate<String> matches) {
      return types.contains(type)
          && (accounts.isEmpty() || accounts.contains(Integer.toString(actor)))
          && (query.isBlank() || matches.test(query));
    }
  }

  /** Null when a PUT omits it (an older client): the saved rules are then left untouched. */
  public List<Block> blocks;
}
