//! In-process Prometheus metrics for traffic, latency, orders and admission.
//!
//! No dependency: counters live behind one mutex and render to the Prometheus
//! text format. Every label value comes from a fixed set chosen by the service
//! (route templates, known methods, status codes, outcome names), never from
//! request content, so label cardinality is bounded and no identifier leaks.
use axum::{
    extract::{MatchedPath, Request, State},
    http::Method,
    middleware::Next,
    response::Response,
};
use std::{
    collections::BTreeMap,
    fmt::Write,
    sync::{Arc, Mutex},
    time::Instant,
};

/// Upper bounds, in seconds, of the request-duration histogram buckets.
const BUCKETS: [f64; 11] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
];

/// Final outcome of one `POST /api/v1/orders` that reached the handler.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum OrderOutcome {
    Filled,
    Replayed,
    PriceMoved,
    InsufficientFunds,
    QuoteExpired,
    IdempotencyConflict,
    Rejected,
    Busy,
    Error,
}
impl OrderOutcome {
    fn label(self) -> &'static str {
        match self {
            Self::Filled => "filled",
            Self::Replayed => "replayed",
            Self::PriceMoved => "price_moved",
            Self::InsufficientFunds => "insufficient_funds",
            Self::QuoteExpired => "quote_expired",
            Self::IdempotencyConflict => "idempotency_conflict",
            Self::Rejected => "rejected",
            Self::Busy => "busy",
            Self::Error => "error",
        }
    }
}

/// Why the service turned work away before doing it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Admission {
    /// The process-wide signup window (30 per minute) was full.
    SignupWindow,
    /// The durable account ceiling was reached.
    Capacity,
    /// All blocking-work permits were taken.
    Busy,
}
impl Admission {
    fn label(self) -> &'static str {
        match self {
            Self::SignupWindow => "signup_window",
            Self::Capacity => "capacity",
            Self::Busy => "busy",
        }
    }
}

/// PostgreSQL failures for which the complete transaction can safely be retried.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum DatabaseRetry {
    Serialization,
    Deadlock,
}

impl DatabaseRetry {
    fn label(self) -> &'static str {
        match self {
            Self::Serialization => "serialization",
            Self::Deadlock => "deadlock",
        }
    }
}

#[derive(Default)]
struct Histogram {
    buckets: [u64; BUCKETS.len()],
    count: u64,
    sum_micros: u64,
}

impl Histogram {
    fn record(&mut self, seconds: f64) {
        for (bucket, bound) in self.buckets.iter_mut().zip(BUCKETS) {
            if seconds <= bound {
                *bucket += 1;
            }
        }
        self.count += 1;
        self.sum_micros = self
            .sum_micros
            .saturating_add((seconds * 1_000_000.0) as u64);
    }
}

#[derive(Default)]
struct Database {
    pool_wait: Histogram,
    retries: BTreeMap<DatabaseRetry, u64>,
}

#[derive(Default)]
struct Inner {
    requests: BTreeMap<(String, &'static str, u16), u64>,
    durations: BTreeMap<String, Histogram>,
    orders: BTreeMap<(&'static str, OrderOutcome), u64>,
    admission: BTreeMap<Admission, u64>,
    database: Option<Database>,
}

#[derive(Clone, Default)]
pub struct Metrics(Arc<Mutex<Inner>>);

impl Metrics {
    fn with(&self, f: impl FnOnce(&mut Inner)) {
        // A poisoned lock only means another thread panicked mid-update; the
        // counters are still usable, and metrics must never fail a request.
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut inner);
    }

    pub fn record_request(&self, route: &str, method: &Method, status: u16, seconds: f64) {
        let method = method_label(method);
        self.with(|inner| {
            *inner
                .requests
                .entry((route.to_owned(), method, status))
                .or_default() += 1;
            let histogram = inner.durations.entry(route.to_owned()).or_default();
            histogram.record(seconds);
        });
    }

    pub fn record_order(&self, side: &'static str, outcome: OrderOutcome) {
        self.with(|inner| *inner.orders.entry((side, outcome)).or_default() += 1);
    }

    pub fn record_admission(&self, reason: Admission) {
        self.with(|inner| *inner.admission.entry(reason).or_default() += 1);
    }

    pub(crate) fn enable_database(&self) {
        self.with(|inner| {
            inner.database.get_or_insert_with(Database::default);
        });
    }

    pub(crate) fn record_db_pool_wait(&self, seconds: f64) {
        self.with(|inner| {
            inner
                .database
                .get_or_insert_with(Database::default)
                .pool_wait
                .record(seconds)
        });
    }

    pub(crate) fn record_db_retry(&self, reason: DatabaseRetry) {
        self.with(|inner| {
            *inner
                .database
                .get_or_insert_with(Database::default)
                .retries
                .entry(reason)
                .or_default() += 1
        });
    }

    /// Append the in-process metrics to a Prometheus text exposition.
    pub fn render(&self, out: &mut String) {
        let inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let _ = writeln!(
            out,
            "# HELP mtl_build_info Running service build.\n# TYPE mtl_build_info gauge\nmtl_build_info{{version=\"{}\",revision=\"{}\"}} 1",
            escape(env!("CARGO_PKG_VERSION")),
            escape(option_env!("MTL_BUILD_REVISION").unwrap_or("unknown")),
        );

        out.push_str("# HELP mtl_http_requests_total HTTP requests by route template, method and status.\n# TYPE mtl_http_requests_total counter\n");
        for ((route, method, status), n) in &inner.requests {
            let _ = writeln!(
                out,
                "mtl_http_requests_total{{route=\"{}\",method=\"{method}\",status=\"{status}\"}} {n}",
                escape(route)
            );
        }

        out.push_str("# HELP mtl_http_request_duration_seconds HTTP request duration by route template.\n# TYPE mtl_http_request_duration_seconds histogram\n");
        for (route, h) in &inner.durations {
            let route = escape(route);
            for (bound, n) in BUCKETS.iter().zip(h.buckets) {
                let _ = writeln!(
                    out,
                    "mtl_http_request_duration_seconds_bucket{{route=\"{route}\",le=\"{bound}\"}} {n}"
                );
            }
            let _ = writeln!(
                out,
                "mtl_http_request_duration_seconds_bucket{{route=\"{route}\",le=\"+Inf\"}} {}\nmtl_http_request_duration_seconds_sum{{route=\"{route}\"}} {}\nmtl_http_request_duration_seconds_count{{route=\"{route}\"}} {}",
                h.count,
                h.sum_micros as f64 / 1_000_000.0,
                h.count
            );
        }

        out.push_str("# HELP mtl_orders_total Paper order requests by side and outcome.\n# TYPE mtl_orders_total counter\n");
        for ((side, outcome), n) in &inner.orders {
            let _ = writeln!(
                out,
                "mtl_orders_total{{side=\"{side}\",outcome=\"{}\"}} {n}",
                outcome.label()
            );
        }

        out.push_str("# HELP mtl_admission_rejected_total Work turned away before it started, by reason.\n# TYPE mtl_admission_rejected_total counter\n");
        for (reason, n) in &inner.admission {
            let _ = writeln!(
                out,
                "mtl_admission_rejected_total{{reason=\"{}\"}} {n}",
                reason.label()
            );
        }

        if let Some(database) = &inner.database {
            out.push_str("# HELP mtl_db_pool_wait_seconds Time waiting for PostgreSQL checkout, including failed checkouts.\n# TYPE mtl_db_pool_wait_seconds histogram\n");
            let h = &database.pool_wait;
            for (bound, n) in BUCKETS.iter().zip(h.buckets) {
                let _ = writeln!(out, "mtl_db_pool_wait_seconds_bucket{{le=\"{bound}\"}} {n}");
            }
            let _ = writeln!(
                out,
                "mtl_db_pool_wait_seconds_bucket{{le=\"+Inf\"}} {}\nmtl_db_pool_wait_seconds_sum {}\nmtl_db_pool_wait_seconds_count {}",
                h.count,
                h.sum_micros as f64 / 1_000_000.0,
                h.count
            );
            out.push_str("# HELP mtl_db_tx_retries_total PostgreSQL transaction retries by failure reason, excluding the terminal failed attempt.\n# TYPE mtl_db_tx_retries_total counter\n");
            for reason in [DatabaseRetry::Serialization, DatabaseRetry::Deadlock] {
                let _ = writeln!(
                    out,
                    "mtl_db_tx_retries_total{{reason=\"{}\"}} {}",
                    reason.label(),
                    database.retries.get(&reason).copied().unwrap_or(0)
                );
            }
        }
    }
}

/// Count every routed request by its route template, never its raw path.
pub async fn track(State(metrics): State<Metrics>, request: Request, next: Next) -> Response {
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("unmatched", MatchedPath::as_str)
        .to_owned();
    let method = request.method().clone();
    let started = Instant::now();
    let response = next.run(request).await;
    metrics.record_request(
        &route,
        &method,
        response.status().as_u16(),
        started.elapsed().as_secs_f64(),
    );
    response
}

fn method_label(method: &Method) -> &'static str {
    match *method {
        Method::GET => "GET",
        Method::POST => "POST",
        Method::PUT => "PUT",
        Method::DELETE => "DELETE",
        Method::PATCH => "PATCH",
        Method::HEAD => "HEAD",
        Method::OPTIONS => "OPTIONS",
        _ => "other",
    }
}

fn escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn histogram_buckets_are_cumulative() {
        let metrics = Metrics::default();
        metrics.record_request("/x", &Method::GET, 200, 0.003);
        metrics.record_request("/x", &Method::GET, 200, 0.3);
        metrics.record_request("/x", &Method::GET, 200, 30.0);
        let mut out = String::new();
        metrics.render(&mut out);
        assert!(out.contains("_bucket{route=\"/x\",le=\"0.005\"} 1\n"));
        assert!(out.contains("_bucket{route=\"/x\",le=\"0.5\"} 2\n"));
        assert!(out.contains("_bucket{route=\"/x\",le=\"10\"} 2\n"));
        assert!(out.contains("_bucket{route=\"/x\",le=\"+Inf\"} 3\n"));
        assert!(out.contains("_count{route=\"/x\"} 3\n"));
        assert!(out.contains("_sum{route=\"/x\"} 30.303\n"));
    }

    #[test]
    fn unknown_methods_collapse_to_one_label() {
        assert_eq!(method_label(&Method::from_bytes(b"BREW").unwrap()), "other");
    }

    #[test]
    fn label_values_are_escaped() {
        assert_eq!(escape("a\"b\\c\nd"), "a\\\"b\\\\c\\nd");
    }

    #[test]
    fn database_metrics_are_opt_in_and_use_cumulative_wait_buckets() {
        let metrics = Metrics::default();
        let mut out = String::new();
        metrics.render(&mut out);
        assert!(
            !out.contains("mtl_db_"),
            "SQLite must not publish fictitious pool metrics"
        );
        metrics.enable_database();
        metrics.record_db_pool_wait(0.003);
        metrics.record_db_pool_wait(0.3);
        metrics.record_db_pool_wait(1.01);
        metrics.record_db_retry(DatabaseRetry::Serialization);
        out.clear();
        metrics.render(&mut out);
        assert!(out.contains("mtl_db_pool_wait_seconds_bucket{le=\"0.005\"} 1\n"));
        assert!(out.contains("mtl_db_pool_wait_seconds_bucket{le=\"0.5\"} 2\n"));
        assert!(out.contains("mtl_db_pool_wait_seconds_bucket{le=\"+Inf\"} 3\n"));
        assert!(out.contains("mtl_db_pool_wait_seconds_sum 1.313\n"));
        assert!(out.contains("mtl_db_pool_wait_seconds_count 3\n"));
        assert!(out.contains("mtl_db_tx_retries_total{reason=\"serialization\"} 1\n"));
        assert!(out.contains("mtl_db_tx_retries_total{reason=\"deadlock\"} 0\n"));
    }
}
