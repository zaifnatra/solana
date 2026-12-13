#[path = "common/postgres.rs"]
mod support;

use axum::http::StatusCode;
use serde_json::{Value, json};
use support::Database;

fn creator(symbol: &str) -> Value {
    json!({"symbol":symbol,"name":"Original artist","genre":"Jazz","description":"Original story"})
}

fn edit() -> Value {
    json!({"name":"Updated artist","genre":"Soul","description":"Updated story","bio":"New bio","image_url":"","website_url":"","music_url":"","featured_release_id":null})
}

// A nontransactional sequence makes each injected failure deterministic across
// rollbacks. The view remains updatable; only the response SELECT is faulted.
fn fail_response_reads(db: &Database, table: &str, query: &str, code: &str, failures: i64) {
    assert!(matches!(table, "profiles" | "artists"));
    assert!(matches!(code, "40001" | "40P01" | "XX000"));
    db.pool()
        .get()
        .unwrap()
        .batch_execute(&format!(
            "CREATE SEQUENCE response_read_attempts;
         CREATE FUNCTION fail_response_read() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
         BEGIN
             IF position('{query}' in current_query()) > 0 THEN
                 IF nextval('response_read_attempts') <= {failures} THEN
                     RAISE EXCEPTION 'injected response read failure' USING ERRCODE = '{code}';
                 END IF;
             END IF;
             RETURN true;
         END; $$;
         ALTER TABLE {table} RENAME TO {table}_store;
         CREATE VIEW {table} AS SELECT * FROM {table}_store WHERE fail_response_read();"
        ))
        .unwrap();
}

#[test]
fn profile_response_errors_retry_the_complete_write_or_roll_it_back() {
    for (code, failures, expected_status, attempts) in [
        ("40001", 1, StatusCode::OK, 2),
        ("40P01", 1, StatusCode::OK, 2),
        ("40001", 100, StatusCode::SERVICE_UNAVAILABLE, 3),
        ("40P01", 100, StatusCode::SERVICE_UNAVAILABLE, 3),
        ("XX000", 1, StatusCode::INTERNAL_SERVER_ERROR, 1),
    ] {
        let Some(db) = Database::new() else { return };
        let token = db.session();
        fail_response_reads(
            &db,
            "profiles",
            "SELECT display_name,bio FROM profiles",
            code,
            failures,
        );
        let (status, body) = db.call(
            "PUT",
            "/api/v1/profile",
            &token,
            json!({"display_name":"Changed name","bio":"Changed bio"}),
        );
        assert_eq!(status, expected_status, "SQLSTATE {code}: {body}");
        let mut conn = db.pool().get().unwrap();
        let actual_attempts: i64 = conn
            .query_one("SELECT last_value FROM response_read_attempts", &[])
            .unwrap()
            .get(0);
        assert_eq!(actual_attempts, attempts, "SQLSTATE {code}");
        let row = conn
            .query_one("SELECT display_name,bio FROM profiles_store", &[])
            .unwrap();
        if status == StatusCode::OK {
            assert_eq!(row.get::<_, String>(0), "Changed name");
            assert_eq!(row.get::<_, String>(1), "Changed bio");
            assert_eq!(body["profile"]["display_name"], "Changed name");
        } else {
            assert_eq!(row.get::<_, String>(0), "New supporter");
            assert_eq!(row.get::<_, String>(1), "");
        }
    }
}

#[test]
fn artist_response_errors_preserve_registration_atomicity_and_retry() {
    for (code, expected_status, attempts) in [
        ("40001", StatusCode::CREATED, 2),
        ("40P01", StatusCode::CREATED, 2),
        ("XX000", StatusCode::INTERNAL_SERVER_ERROR, 1),
    ] {
        let Some(db) = Database::new() else { return };
        let token = db.session();
        fail_response_reads(&db, "artists", "SELECT a.symbol,m.name", code, 1);
        let (status, body) = db.call("POST", "/api/v1/artists", &token, creator("RETRY"));
        assert_eq!(status, expected_status, "SQLSTATE {code}: {body}");
        let mut conn = db.pool().get().unwrap();
        let actual_attempts: i64 = conn
            .query_one("SELECT last_value FROM response_read_attempts", &[])
            .unwrap()
            .get(0);
        assert_eq!(actual_attempts, attempts);
        let markets: i64 = conn
            .query_one("SELECT COUNT(*) FROM markets WHERE symbol='RETRY'", &[])
            .unwrap()
            .get(0);
        let artists: i64 = conn
            .query_one(
                "SELECT COUNT(*) FROM artists_store WHERE symbol='RETRY'",
                &[],
            )
            .unwrap()
            .get(0);
        let expected = i64::from(status == StatusCode::CREATED);
        assert_eq!((markets, artists), (expected, expected));
    }
}

#[test]
fn artist_edits_are_owned_atomic_and_keep_original_registration_replay() {
    let Some(db) = Database::new() else { return };
    let owner = db.session();
    let other = db.session();
    let original = creator("EDIT");
    db.expect(
        "POST",
        "/api/v1/artists",
        &owner,
        original.clone(),
        StatusCode::CREATED,
    );
    db.expect(
        "POST",
        "/api/v1/artists",
        &other,
        creator("OTHER"),
        StatusCode::CREATED,
    );
    let foreign = db.expect(
        "POST",
        "/api/v1/artists/OTHER/releases",
        &other,
        json!({"title":"Other release"}),
        StatusCode::CREATED,
    )["release"]["id"]
        .clone();
    let before = db.expect(
        "GET",
        "/api/v1/artists/EDIT",
        "",
        Value::Null,
        StatusCode::OK,
    );
    for token in ["", &other] {
        db.expect(
            "PUT",
            "/api/v1/artists/EDIT",
            token,
            edit(),
            if token.is_empty() {
                StatusCode::UNAUTHORIZED
            } else {
                StatusCode::FORBIDDEN
            },
        );
    }
    for (key, value) in [
        ("featured_release_id", foreign),
        (
            "featured_release_id",
            json!(uuid::Uuid::new_v4().to_string()),
        ),
        ("website_url", json!("http://example.com")),
        ("image_url", json!("https://127.0.0.1/private")),
        ("name", json!(" ")),
        ("bio", json!("x".repeat(1501))),
        ("owner_id", json!("someone else")),
        ("supply", json!(100)),
    ] {
        let mut input = edit();
        input[key] = value;
        db.expect(
            "PUT",
            "/api/v1/artists/EDIT",
            &owner,
            input,
            StatusCode::UNPROCESSABLE_ENTITY,
        );
        assert_eq!(
            db.expect(
                "GET",
                "/api/v1/artists/EDIT",
                "",
                Value::Null,
                StatusCode::OK
            ),
            before
        );
    }
    db.expect(
        "PUT",
        "/api/v1/artists/EDIT",
        &owner,
        edit(),
        StatusCode::OK,
    );
    let replay = db.expect("POST", "/api/v1/artists", &owner, original, StatusCode::OK);
    assert_eq!(replay["artist"]["name"], "Updated artist");
    db.expect(
        "PUT",
        "/api/v1/profile",
        &owner,
        json!({"display_name":"Owner","bio":"Private account bio"}),
        StatusCode::OK,
    );
    let untouched = db.expect(
        "GET",
        "/api/v1/profile",
        &other,
        Value::Null,
        StatusCode::OK,
    );
    assert_eq!(untouched["profile"]["display_name"], "New supporter");
    assert_eq!(untouched["profile"]["bio"], "");
}

#[test]
fn release_cap_replays_and_followed_feed_remain_account_scoped() {
    let Some(db) = Database::new() else { return };
    let owner = db.session();
    let listener = db.session();
    let stranger = db.session();
    db.expect(
        "POST",
        "/api/v1/artists",
        &owner,
        creator("SONGS"),
        StatusCode::CREATED,
    );
    let original = json!({"title":"First song","description":"Original story","idempotency_key":uuid::Uuid::new_v4().to_string()});
    let first = db.expect(
        "POST",
        "/api/v1/artists/SONGS/releases",
        &owner,
        original.clone(),
        StatusCode::CREATED,
    );
    let mut changed = original.clone();
    changed["title"] = json!("Different song");
    db.expect(
        "POST",
        "/api/v1/artists/SONGS/releases",
        &owner,
        changed,
        StatusCode::CONFLICT,
    );
    db.expect(
        "POST",
        "/api/v1/artists/SONGS/releases",
        &stranger,
        json!({"title":"Imposter"}),
        StatusCode::FORBIDDEN,
    );
    for n in 1..99 {
        db.expect(
            "POST",
            "/api/v1/artists/SONGS/releases",
            &owner,
            json!({"title":format!("Song {n}")}),
            StatusCode::CREATED,
        );
    }
    let results = db.concurrent_calls(
        "POST",
        "/api/v1/artists/SONGS/releases",
        &owner,
        [
            json!({"title":"Last slot A"}),
            json!({"title":"Last slot B"}),
        ],
    );
    let statuses = [results.0.0, results.1.0];
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::CREATED)
            .count(),
        1
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::UNPROCESSABLE_ENTITY)
            .count(),
        1
    );
    let replay = db.expect(
        "POST",
        "/api/v1/artists/SONGS/releases",
        &owner,
        original,
        StatusCode::OK,
    );
    assert_eq!(replay, first);
    db.expect(
        "PUT",
        "/api/v1/artists/SONGS/follow",
        &listener,
        json!({"following":true}),
        StatusCode::OK,
    );
    let feed = db.expect(
        "GET",
        "/api/v1/feed",
        &listener,
        Value::Null,
        StatusCode::OK,
    );
    assert_eq!(feed["following"].as_array().unwrap().len(), 1);
    assert_eq!(feed["releases"].as_array().unwrap().len(), 100);
    assert_eq!(feed["releases"][99]["id"], first["release"]["id"]);
    let empty = db.expect(
        "GET",
        "/api/v1/feed",
        &stranger,
        Value::Null,
        StatusCode::OK,
    );
    assert_eq!(empty, json!({"following":[],"releases":[]}));
    db.expect(
        "PUT",
        "/api/v1/artists/SONGS/follow",
        &listener,
        json!({"following":false}),
        StatusCode::OK,
    );
    assert_eq!(
        db.expect(
            "GET",
            "/api/v1/feed",
            &listener,
            Value::Null,
            StatusCode::OK
        ),
        empty
    );
}
