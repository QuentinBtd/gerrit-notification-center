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

  /** Alerts never delivered to this account: any listed type, project or actor blocks one. */
  public static final class Mutes {
    public List<String> types = new ArrayList<>();

    /** Exact names, or a prefix ending in "*" ("infra/*"). */
    public List<String> projects = new ArrayList<>();

    /** Account IDs. A PUT also accepts a username or plain email for a new entry. */
    public List<String> accounts = new ArrayList<>();

    /** Output only: account ID to its label, the username while the caller can see it. */
    public Map<String, String> names;

    public boolean blocks(String type, int actor, String project) {
      return types.contains(type)
          || accounts.contains(Integer.toString(actor))
          || projects.stream()
              .anyMatch(p ->
                  p.endsWith("*")
                      ? project.startsWith(p.substring(0, p.length() - 1))
                      : project.equals(p));
    }
  }

  /** Null when a PUT omits it (an older client): the saved rules are then left untouched. */
  public Mutes mutes;
}
