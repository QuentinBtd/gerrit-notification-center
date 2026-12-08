package io.github.quentinbtd.gerrit.notifications;

import static org.junit.Assert.*;

import java.nio.file.Files;
import java.util.*;
import org.junit.Test;

public class StoreTest {
  @Test
  public void upgradesVersionOneWithoutDroppingInbox() throws Exception {
    String url = "jdbc:h2:" + Files.createTempDirectory("notifications-v1").resolve("inbox");
    try (var store = new H2Store(url)) {
      store.insert(7, "preserved", "COMMENT", 8, "p", 12, "/c/p/+/12", 100);
    }
    // Recreate the exact version-1 boundary: schema-2/3 tables, columns and ledger entries absent.
    try (var c = java.sql.DriverManager.getConnection(url, "sa", "");
        var s = c.createStatement()) {
      s.execute("DROP TABLE comment_events");
      s.execute("DROP INDEX inbox_account_saved");
      s.execute("ALTER TABLE notifications DROP COLUMN saved_at");
      s.execute("DELETE FROM schema_version WHERE version>=2");
    }
    try (var store = new H2Store(url)) {
      assertEquals(1, store.page(7, "all", null, Long.MAX_VALUE, 50).size());
      assertTrue(store.claimComment("p", 12, "comment", "event", 100));
    }
    try (var c = java.sql.DriverManager.getConnection(url, "sa", "");
        var s = c.createStatement();
        var r = s.executeQuery("SELECT MAX(version) FROM schema_version")) {
      assertTrue(r.next());
      assertEquals(4, r.getInt(1));
    }
  }

  @Test
  public void inlineIdentityBindsToFirstEventAndSurvivesRepeatedCallbacks() throws Exception {
    try (var store = new H2Store("jdbc:h2:mem:inline-identities")) {
      assertTrue(store.claimComment("p", 12, "comment-uuid", "event-a", 100));
      assertTrue(store.claimComment("p", 12, "comment-uuid", "event-a", 100));
      assertFalse(store.claimComment("p", 12, "comment-uuid", "event-b", 101));
      assertTrue(store.claimComment("p", 12, "another-uuid", "event-b", 101));
    }
  }

  @Test
  public void scopesMutationsPaginatesFiltersAndRetains() throws Exception {
    try (H2Store store = new H2Store("jdbc:h2:mem:state")) {
      for (int i = 1; i <= 4; i++)
        store.insert(7, "e" + i, i == 4 ? "MERGED" : "COMMENT", 8, "p", 12, "/c/p/+/12", i * 100);
      var first = store.page(7, "all", null, Long.MAX_VALUE, 2);
      assertEquals(2, first.size());
      long id = first.get(0).id();
      assertFalse(store.update(8, id, "read", 500));
      assertTrue(store.update(7, id, "read", 500));
      assertEquals(3, store.page(7, "unread", null, Long.MAX_VALUE, 100).size());
      assertTrue(store.update(7, id, "unread", 500));
      assertEquals(4, store.page(7, "unread", null, Long.MAX_VALUE, 100).size());
      assertTrue(store.update(7, id, "archive", 500));
      assertEquals(1, store.page(7, "archived", "MERGED", Long.MAX_VALUE, 100).size());
      assertEquals(2, store.page(7, "all", null, first.get(1).id(), 2).size());
      assertTrue(store.update(7, id, "unarchive", 500));
      assertEquals(4, store.page(7, "all", null, Long.MAX_VALUE, 100).size());
      assertTrue(store.update(7, id, "archive", 500));
      long oldest = store.page(7, "all", null, Long.MAX_VALUE, 100).getLast().id();
      assertTrue(store.update(7, oldest, "save", 500));
      assertEquals(oldest, store.page(7, "saved", null, Long.MAX_VALUE, 100).get(0).id());
      // Saved rows survive retention.
      assertEquals(1, store.prune(300));
      assertEquals(2, store.page(7, "all", null, Long.MAX_VALUE, 100).size());
      assertTrue(store.update(7, oldest, "unsave", 500));
      assertTrue(store.page(7, "saved", null, Long.MAX_VALUE, 100).isEmpty());
    }
  }

  @Test
  public void rejectsFutureSchema() throws Exception {
    String url = "jdbc:h2:mem:future;DB_CLOSE_DELAY=-1";
    try (var c = java.sql.DriverManager.getConnection(url, "sa", "");
        var s = c.createStatement()) {
      s.execute("CREATE TABLE schema_version(version INT PRIMARY KEY)");
      s.execute("INSERT INTO schema_version VALUES(999)");
    }
    try {
      new H2Store(url);
      fail("future schema must fail closed");
    } catch (java.sql.SQLException expected) {
      assertTrue(expected.getMessage().contains("schema"));
    }
  }

  @Test
  public void persistsAndDeduplicatesAcrossRestart() throws Exception {
    String url = "jdbc:h2:" + Files.createTempDirectory("notifications-test").resolve("inbox");
    try (H2Store store = new H2Store(url)) {
      store.insert(7, "event-1", "COMMENT", 8, "project", 12, "/c/project/+/12", 100);
      store.insert(7, "event-1", "COMMENT", 8, "project", 12, "/c/project/+/12", 100);
      assertEquals(1, store.page(7, "all", null, Long.MAX_VALUE, 50).size());
      assertTrue(store.page(8, "all", null, Long.MAX_VALUE, 50).isEmpty());
    }
    try (H2Store store = new H2Store(url)) {
      assertEquals(1, store.page(7, "unread", null, Long.MAX_VALUE, 50).size());
    }
  }

  @Test
  public void schema4PreferencesUpgradeToDropdownBell() throws Exception {
    String url = "jdbc:h2:" + Files.createTempDirectory("notifications-v4").resolve("inbox");
    try (var store = new H2Store(url)) {
      var p = new Preferences();
      p.email = false;
      p.browser = true;
      p.subscriptions = List.of(new Preferences.Subscription("branch:main", List.of("MERGED")));
      store.savePreferences(7, p);
    }
    // Recreate the released schema-4 boundary: an existing row without the bell column.
    try (var c = java.sql.DriverManager.getConnection(url, "sa", "");
        var s = c.createStatement()) {
      s.execute("ALTER TABLE preferences DROP COLUMN bell");
      s.execute("DELETE FROM schema_version WHERE version>=5");
    }
    try (var store = new H2Store(url)) {
      var read = store.preferences(7);
      assertEquals("dropdown", read.bell);
      assertFalse(read.email);
      assertTrue(read.browser);
      assertEquals("branch:main", read.subscriptions.get(0).query);
      assertEquals(List.of("MERGED"), read.subscriptions.get(0).types);
    }
  }

  @Test
  public void preferencesRoundTripAndReplaceSubscriptions() throws Exception {
    try (var store = new H2Store("jdbc:h2:mem:preferences")) {
      assertTrue(store.preferences(7).email); // on by default
      assertTrue(store.preferences(7).subscriptions.isEmpty());
      var p = new Preferences();
      p.email = false;
      p.subscriptions =
          List.of(
              new Preferences.Subscription("project:^team/.*", List.of("NEW_CHANGE", "MERGED")),
              new Preferences.Subscription("branch:main", List.of("COMMENT")));
      store.savePreferences(7, p);
      var read = store.preferences(7);
      assertFalse(read.email);
      assertFalse(read.browser);
      assertEquals("dropdown", read.bell); // default
      assertEquals("project:^team/.*", read.subscriptions.get(0).query);
      assertEquals(List.of("NEW_CHANGE", "MERGED"), read.subscriptions.get(0).types);
      assertEquals(Set.of(7), store.subscriptions().keySet());
      p.subscriptions = List.of(p.subscriptions.get(1));
      p.bell = "drawer";
      store.savePreferences(7, p);
      assertEquals(1, store.preferences(7).subscriptions.size());
      assertEquals("drawer", store.preferences(7).bell);
      assertTrue(store.preferences(8).subscriptions.isEmpty());
      p.mutes = new Preferences.Mutes();
      p.mutes.types = List.of("MERGED");
      p.mutes.projects = List.of("sandbox", "infra/*");
      p.mutes.accounts = List.of("42");
      store.savePreferences(7, p);
      var mutes = store.preferences(7).mutes;
      assertEquals(List.of("MERGED"), mutes.types);
      assertEquals(List.of("infra/*", "sandbox"), mutes.projects);
      assertEquals(List.of("42"), mutes.accounts);
      p.mutes = null; // omitted: kept
      store.savePreferences(7, p);
      assertEquals(List.of("42"), store.mutes(7).accounts);
      try (var c = java.sql.DriverManager.getConnection("jdbc:h2:mem:preferences", "sa", "");
          var s = c.createStatement()) {
        s.execute("INSERT INTO mutes VALUES (7,'branches','main')"); // a newer build's kind
      }
      p.mutes = new Preferences.Mutes();
      store.savePreferences(7, p);
      assertTrue(store.preferences(7).mutes.projects.isEmpty());
      try (var c = java.sql.DriverManager.getConnection("jdbc:h2:mem:preferences", "sa", "");
          var s = c.createStatement();
          var r = s.executeQuery("SELECT COUNT(*) FROM mutes WHERE kind='branches'")) {
        assertTrue(r.next() && r.getInt(1) == 1);
      }
    }
  }
}
