use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use mtl_service::{AppState, INITIAL_CASH, metrics_router, now, router};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

async fn call(app: &Router, method: &str, path: &str, token: &str, body: Value) -> StatusCode {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("Content-Type", "application/json");
    if !token.is_empty() {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
        .status()
}
async fn text(app: &Router, path: &str) -> (StatusCode, String) {
    let response = app
        .clone()
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}
async fn session(app: &Router) -> String {
    let response = app
        .clone()
        .oneshot(
            Request::post("/api/v1/sessions")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    body["token"].as_str().unwrap().into()
}
fn order(side: &str, quantity: u64, limit: u64) -> Value {
    json!({"symbol":"ECHO","side":side,"quantity":quantity,"limit_lamports":limit,
        "expires_at":now()+30,"idempotency_key":Uuid::new_v4().to_string()})
}
/// The value of one exact series line, or 0 when the series is absent.
fn sample(exposition: &str, series: &str) -> u64 {
    exposition
        .lines()
        .find_map(|line| line.strip_prefix(series)?.strip_prefix(' '))
        .map_or(0, |value| value.parse().unwrap())
}

#[tokio::test]
async fn requests_are_counted_by_route_template_without_identifiers() {
    let state = AppState::open(":memory:", 100).unwrap();
    let app = router(state);
    let token = session(&app).await;
    assert_eq!(
        call(&app, "GET", "/api/v1/artists/NOPE", "", Value::Null).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, "GET", "/api/v1/artists/OTHER", "", Value::Null).await,
        StatusCode::NOT_FOUND
    );
    call(&app, "GET", "/api/v1/account", &token, Value::Null).await;

    let (status, out) = text(&app, "/metrics").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        sample(
            &out,
            r#"mtl_http_requests_total{route="/api/v1/artists/{symbol}",method="GET",status="404"}"#
        ),
        2
    );
    assert_eq!(
        sample(
            &out,
            r#"mtl_http_requests_total{route="/api/v1/account",method="GET",status="200"}"#
        ),
        1
    );
    assert_eq!(
        sample(
            &out,
            r#"mtl_http_request_duration_seconds_count{route="/api/v1/artists/{symbol}"}"#
        ),
        2
    );
    assert!(out.contains(r#"mtl_build_info{version=""#));
    // Raw paths, symbols and credentials never become label values.
    for leaked in ["NOPE", "OTHER", token.as_str()] {
        assert!(!out.contains(leaked), "metrics exposed {leaked}");
    }
    // The existing aggregate gauges are still served.
    assert_eq!(sample(&out, "mtl_accounts"), 1);
}

#[tokio::test]
async fn order_outcomes_are_classified() {
    let app = router(AppState::open(":memory:", 100).unwrap());
    let token = session(&app).await;

    let filled = order("buy", 2, INITIAL_CASH);
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", &token, filled.clone()).await,
        StatusCode::OK
    );
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", &token, filled.clone()).await,
        StatusCode::OK
    );
    let mut reused = filled.clone();
    reused["quantity"] = json!(3);
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", &token, reused).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", &token, order("buy", 1, 1)).await,
        StatusCode::CONFLICT
    );
    // A second account holds nothing, so selling one token it doesn't have is
    // insufficient funds (the market itself has supply after the buy above).
    let empty = session(&app).await;
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", &empty, order("sell", 1, 0)).await,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let mut expired = order("buy", 1, INITIAL_CASH);
    expired["expires_at"] = json!(now() - 1);
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", &token, expired).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&app, "POST", "/api/v1/orders", "", order("sell", 1, 0)).await,
        StatusCode::UNAUTHORIZED
    );

    let (_, out) = text(&app, "/metrics").await;
    for (side, outcome, expected) in [
        ("buy", "filled", 1),
        ("buy", "replayed", 1),
        ("buy", "idempotency_conflict", 1),
        ("buy", "price_moved", 1),
        ("sell", "insufficient_funds", 1),
        ("buy", "quote_expired", 1),
        ("sell", "rejected", 1),
    ] {
        assert_eq!(
            sample(
                &out,
                &format!(r#"mtl_orders_total{{side="{side}",outcome="{outcome}"}}"#)
            ),
            expected,
            "{side} {outcome}\n{out}"
        );
    }
}

#[tokio::test]
async fn admission_rejections_are_counted_by_reason() {
    let app = router(AppState::open(":memory:", 1).unwrap());
    session(&app).await;
    assert_eq!(
        call(&app, "POST", "/api/v1/sessions", "", Value::Null).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // 2 attempts so far; the window admits 30 per minute.
    for _ in 0..28 {
        call(&app, "POST", "/api/v1/sessions", "", Value::Null).await;
    }
    assert_eq!(
        call(&app, "POST", "/api/v1/sessions", "", Value::Null).await,
        StatusCode::TOO_MANY_REQUESTS
    );

    let (_, out) = text(&app, "/metrics").await;
    assert_eq!(
        sample(&out, r#"mtl_admission_rejected_total{reason="capacity"}"#),
        29
    );
    assert_eq!(
        sample(
            &out,
            r#"mtl_admission_rejected_total{reason="signup_window"}"#
        ),
        1
    );
}

#[tokio::test]
async fn private_metrics_router_serves_only_metrics_and_shares_counters() {
    let state = AppState::open(":memory:", 100).unwrap();
    let app = router(state.clone());
    let private = metrics_router(state);
    call(&app, "GET", "/api/v1/markets", "", Value::Null).await;

    assert_eq!(
        text(&private, "/api/v1/markets").await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(text(&private, "/healthz").await.0, StatusCode::NOT_FOUND);
    let (status, out) = text(&private, "/metrics").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        sample(
            &out,
            r#"mtl_http_requests_total{route="/api/v1/markets",method="GET",status="200"}"#
        ),
        1
    );
    // Scrapes of the private listener are not counted as traffic.
    let (_, again) = text(&private, "/metrics").await;
    assert!(!again.contains(r#"route="/metrics""#));
}
