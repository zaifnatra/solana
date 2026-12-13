use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use mtl_service::{pg, pg_trading};
use postgres::{Client, Config, NoTls};
use serde_json::{Value, json};
use std::str::FromStr;
use tokio::runtime::Runtime;
use tower::ServiceExt;

/// Own a fresh database and keep synchronous PostgreSQL cleanup outside Tokio.
pub struct Database {
    admin: Client,
    name: String,
    app: Option<Router>,
    pool: Option<pg::PgPool>,
    runtime: Runtime,
}

impl Database {
    pub fn new() -> Option<Self> {
        let base = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
        let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
        let mut config = Config::from_str(&base).unwrap();
        config.dbname("postgres");
        let mut admin = config.connect(NoTls).unwrap();
        admin
            .batch_execute(&format!("CREATE DATABASE {name}"))
            .unwrap();
        let pool = pg::connect(&format!("{base} dbname={name}"), None, 4, true).unwrap();
        pg::migrate(&pool).unwrap();
        let app = pg_trading::router(pg_trading::PgAppState::new(pool.clone(), 100).unwrap());
        Some(Self {
            admin,
            name,
            app: Some(app),
            pool: Some(pool),
            runtime: Runtime::new().unwrap(),
        })
    }

    pub fn pool(&self) -> &pg::PgPool {
        self.pool.as_ref().unwrap()
    }

    pub fn call(&self, method: &str, path: &str, token: &str, body: Value) -> (StatusCode, Value) {
        self.runtime.block_on(request(
            self.app.as_ref().unwrap().clone(),
            method,
            path,
            token,
            body,
        ))
    }

    pub fn expect(
        &self,
        method: &str,
        path: &str,
        token: &str,
        body: Value,
        status: StatusCode,
    ) -> Value {
        let (actual, body) = self.call(method, path, token, body);
        // Do not print response bodies: session responses contain bearer tokens.
        assert_eq!(actual, status, "{method} {path}");
        body
    }

    pub fn session(&self) -> String {
        self.expect(
            "POST",
            "/api/v1/sessions",
            "",
            json!({}),
            StatusCode::CREATED,
        )["token"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    // Each integration binary uses a subset of the shared fixture operations.
    #[allow(dead_code)]
    pub fn concurrent_calls(
        &self,
        method: &str,
        path: &str,
        token: &str,
        bodies: [Value; 2],
    ) -> ((StatusCode, Value), (StatusCode, Value)) {
        let [first, second] = bodies;
        self.runtime.block_on(async {
            tokio::join!(
                request(
                    self.app.as_ref().unwrap().clone(),
                    method,
                    path,
                    token,
                    first
                ),
                request(
                    self.app.as_ref().unwrap().clone(),
                    method,
                    path,
                    token,
                    second
                )
            )
        })
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        drop(self.app.take());
        drop(self.pool.take());
        let result = self
            .admin
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.name));
        if !std::thread::panicking() {
            result.unwrap();
        }
    }
}

async fn request(
    app: Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if !token.is_empty() {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    // Axum's JSON extractor reports malformed/unknown fields as plain text.
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
