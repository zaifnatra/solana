//! Apply the PostgreSQL schema with the dedicated owner role before starting
//! the service. No credentials or connection details are printed.

use mtl_service::pg;
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let database_url = std::env::var("MTL_DATABASE_URL")?;
    let ca_file = std::env::var_os("MTL_DATABASE_CA_FILE").map(PathBuf::from);
    let allow_insecure_local =
        std::env::var("MTL_ALLOW_INSECURE_LOCAL_DB").is_ok_and(|value| value == "1");
    let pool = pg::connect(&database_url, ca_file.as_deref(), 1, allow_insecure_local)?;
    pg::migrate(&pool)?;
    pg::verify_schema(&pool)?;
    println!("PostgreSQL schema version 5 ready");
    Ok(())
}
