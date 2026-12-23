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

fn seed_pg_artists(db: &Database, entries: &[(String, i64)]) {
    let mut conn = db.pool().get().unwrap();
    let mut tx = conn.transaction().unwrap();
    for (symbol, created_at) in entries {
        let name = format!("Artist {symbol}");
        let username = format!("@{}", symbol.to_ascii_lowercase());
        tx.execute(
            "INSERT INTO markets(symbol,name,genre) VALUES($1,$2,'Jazz')",
            &[symbol, &name],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO artists(symbol,username,description,bio,image_url,is_demo,created_at) VALUES($1,$2,'Seeded test artist','','/images/user_profile.webp',FALSE,$3)",
            &[symbol, &username, created_at],
        )
        .unwrap();
    }
    tx.commit().unwrap();
}

#[test]
fn artist_list_pagination_cap_walk_stability_and_validation() {
    let Some(db) = Database::new() else { return };
    let entries: Vec<(String, i64)> = (0_i64..105)
        .map(|i| (format!("ART{i:04}"), 2_000 + i / 4))
        .collect();
    seed_pg_artists(&db, &entries);

    // Old clients send no paging parameters and still get every artist.
    let all = db.expect("GET", "/api/v1/artists", "", Value::Null, StatusCode::OK);
    assert_eq!(all["artists"].as_array().unwrap().len(), 110);
    assert!(all["next_cursor"].is_null());

    let first = db.expect(
        "GET",
        "/api/v1/artists?limit=50",
        "",
        Value::Null,
        StatusCode::OK,
    );
    assert_eq!(first["mode"], "paper");
    let first_artists = first["artists"].as_array().unwrap();
    assert_eq!(first_artists.len(), 50);
    assert!(first["next_cursor"].is_string());
    let demo_symbols: Vec<&str> = first_artists
        .iter()
        .take(5)
        .map(|a| a["symbol"].as_str().unwrap())
        .collect();
    assert_eq!(
        demo_symbols,
        vec!["KINJI", "KAYTRA", "LEAN", "TECCA", "BLUE"]
    );

    let capped = db.expect(
        "GET",
        "/api/v1/artists?limit=250",
        "",
        Value::Null,
        StatusCode::OK,
    );
    assert_eq!(capped["artists"].as_array().unwrap().len(), 100);
    assert!(capped["next_cursor"].is_string());

    let mut walked = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let uri = match &cursor {
            Some(token) => format!("/api/v1/artists?limit=30&cursor={token}"),
            None => "/api/v1/artists?limit=30".to_owned(),
        };
        let body = db.expect("GET", &uri, "", Value::Null, StatusCode::OK);
        for artist in body["artists"].as_array().unwrap() {
            walked.push(artist["symbol"].as_str().unwrap().to_owned());
        }
        cursor = body["next_cursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(walked.len(), 110);
    let unique: std::collections::HashSet<&String> = walked.iter().collect();
    assert_eq!(unique.len(), 110);

    let mut mid_walk = Vec::new();
    let p1 = db.expect(
        "GET",
        "/api/v1/artists?limit=4",
        "",
        Value::Null,
        StatusCode::OK,
    );
    for artist in p1["artists"].as_array().unwrap() {
        mid_walk.push(artist["symbol"].as_str().unwrap().to_owned());
    }
    let c1 = p1["next_cursor"].as_str().unwrap().to_owned();
    let p2 = db.expect(
        "GET",
        &format!("/api/v1/artists?limit=4&cursor={c1}"),
        "",
        Value::Null,
        StatusCode::OK,
    );
    for artist in p2["artists"].as_array().unwrap() {
        mid_walk.push(artist["symbol"].as_str().unwrap().to_owned());
    }
    let mut next = p2["next_cursor"].as_str().map(str::to_owned);
    assert!(next.is_some());

    seed_pg_artists(
        &db,
        &[("NEWEST".to_owned(), 9_999), ("AAA000".to_owned(), 2_025)],
    );

    while let Some(token) = next {
        let body = db.expect(
            "GET",
            &format!("/api/v1/artists?limit=30&cursor={token}"),
            "",
            Value::Null,
            StatusCode::OK,
        );
        for artist in body["artists"].as_array().unwrap() {
            mid_walk.push(artist["symbol"].as_str().unwrap().to_owned());
        }
        next = body["next_cursor"].as_str().map(str::to_owned);
    }
    assert_eq!(mid_walk, walked);

    let oversized = format!("/api/v1/artists?cursor={}", "A".repeat(300));
    for path in [
        "/api/v1/artists?cursor=",
        "/api/v1/artists?cursor=not-a-cursor!!!",
        "/api/v1/artists?cursor=e30",
        "/api/v1/artists?cursor=eyJ2IjoyLCJjcmVhdGVkX2F0IjowLCJzeW1ib2wiOiJLSU5KSSJ9",
        "/api/v1/artists?cursor=eyJ2IjoxLCJjcmVhdGVkX2F0IjowLCJzeW1ib2wiOiJiYWQhIn0",
        &oversized,
        "/api/v1/artists?limit=",
        "/api/v1/artists?limit=0",
        "/api/v1/artists?limit=-1",
        "/api/v1/artists?limit=abc",
    ] {
        let (status, body) = db.call("GET", path, "", Value::Null);
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {body}");
        assert!(body["error"].is_string(), "{path}: {body}");
    }
}
