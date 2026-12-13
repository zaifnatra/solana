//! PostgreSQL artist and profile routes, sharing validation and response types
//! with the SQLite implementation until the storage switch is complete.

use crate::{
    ApiError,
    artists::{self, Artist, ProfileInput, Release},
    conflict, curve, internal, now, pg,
    pg_trading::{PgAppState, amount, api_error, authenticate},
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use postgres::{GenericClient, Row};
use serde_json::{Value, json};

const ARTIST_SELECT: &str = "SELECT a.symbol,m.name,a.username,m.genre,a.description,a.bio,a.image_url,a.website_url,a.music_url,a.is_demo,m.supply,m.reserve,(SELECT COUNT(*) FROM follows f WHERE f.symbol=a.symbol),EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=$1),a.owner_id,a.featured_release_id FROM artists a JOIN markets m USING(symbol)";

pub(crate) fn routes() -> Router<PgAppState> {
    Router::new()
        .route("/api/v1/artists", get(list).post(register))
        .route("/api/v1/artists/{symbol}", get(detail).put(update))
        .route(
            "/api/v1/artists/{symbol}/follow",
            axum::routing::put(follow),
        )
        .route(
            "/api/v1/artists/{symbol}/releases",
            axum::routing::post(publish),
        )
        .route("/api/v1/profile", get(profile).put(save_profile))
        .route("/api/v1/feed", get(feed))
}

fn pg_error(error: postgres::Error) -> ApiError {
    api_error(pg::WriteError::Database(error))
}

fn artist_row(row: &Row) -> crate::Result<Artist> {
    let supply = amount(row, 10).map_err(api_error)?;
    Ok(Artist {
        symbol: row.try_get(0).map_err(pg_error)?,
        name: row.try_get(1).map_err(pg_error)?,
        username: row.try_get(2).map_err(pg_error)?,
        genre: row.try_get(3).map_err(pg_error)?,
        description: row.try_get(4).map_err(pg_error)?,
        bio: row.try_get(5).map_err(pg_error)?,
        image_url: row.try_get(6).map_err(pg_error)?,
        website_url: row.try_get(7).map_err(pg_error)?,
        music_url: row.try_get(8).map_err(pg_error)?,
        is_demo: row.try_get(9).map_err(pg_error)?,
        supply,
        reserve_lamports: amount(row, 11).map_err(api_error)?,
        next_token_lamports: curve::buy_cost(supply, 1).ok_or_else(crate::internal)?,
        follower_count: amount(row, 12).map_err(api_error)?,
        following: row.try_get(13).map_err(pg_error)?,
        owner_id: row.try_get(14).map_err(pg_error)?,
        featured_release_id: row.try_get(15).map_err(pg_error)?,
    })
}

fn release_row(row: &Row) -> crate::Result<Release> {
    Ok(Release {
        id: row.try_get(0).map_err(pg_error)?,
        symbol: row.try_get(1).map_err(pg_error)?,
        title: row.try_get(2).map_err(pg_error)?,
        description: row.try_get(3).map_err(pg_error)?,
        preview_url: row.try_get(4).map_err(pg_error)?,
        created_at: amount(row, 5).map_err(api_error)?,
        artist_name: row.try_get(6).map_err(pg_error)?,
    })
}

fn viewer(db: &mut impl GenericClient, hash: Option<String>) -> crate::Result<Option<String>> {
    hash.map(|hash| authenticate(db, &hash).map(|(id, _)| id).map_err(api_error))
        .transpose()
}

fn artist(
    db: &mut impl GenericClient,
    symbol: &str,
    viewer: Option<&str>,
) -> crate::Result<Artist> {
    let row = db
        .query_opt(
            &format!("{ARTIST_SELECT} WHERE a.symbol=$2"),
            &[&viewer, &symbol],
        )
        .map_err(pg_error)?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "Artist not found"))?;
    artist_row(&row)
}

fn profile_response(db: &mut impl GenericClient, id: &str) -> crate::Result<Json<Value>> {
    let profile = db
        .query_one(
            "SELECT display_name,bio FROM profiles WHERE account_id=$1",
            &[&id],
        )
        .map_err(pg_error)?;
    let profile = ProfileInput {
        display_name: profile.try_get(0).map_err(pg_error)?,
        bio: profile.try_get(1).map_err(pg_error)?,
    };
    let owned = db
        .query_opt(
            &format!("{ARTIST_SELECT} WHERE a.owner_id=$2"),
            &[&Some(id), &id],
        )
        .map_err(pg_error)?
        .map(|row| artist_row(&row))
        .transpose()?;
    Ok(Json(json!({"profile":profile,"artist":owned})))
}

async fn list(State(state): State<PgAppState>, headers: HeaderMap) -> crate::Result<Json<Value>> {
    let hash = artists::optional_hash(&headers)?;
    state
        .run(move |pool| {
            let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
            let id = viewer(&mut *db, hash)?;
            let rows = db
                .query(&format!("{ARTIST_SELECT}{}", artists::ARTIST_ORDER), &[&id])
                .map_err(pg_error)?;
            let artists = rows
                .iter()
                .map(artist_row)
                .collect::<crate::Result<Vec<_>>>()?;
            Ok(Json(json!({"artists":artists,"mode":"paper"})))
        })
        .await
}

async fn detail(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
) -> crate::Result<Json<Value>> {
    let hash = artists::optional_hash(&headers)?;
    state.run(move |pool| {
        let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
        let id = viewer(&mut *db, hash)?;
        let current = artist(&mut *db, &symbol, id.as_deref())?;
        let rows = db.query(&format!("{} WHERE r.symbol=$1 ORDER BY r.seq DESC LIMIT 100", artists::RELEASE_SELECT), &[&symbol]).map_err(pg_error)?;
        let releases = rows.iter().map(release_row).collect::<crate::Result<Vec<_>>>()?;
        let featured = current.featured_release_id.as_ref().map(|release_id| {
            let row = db.query_one(&format!("{} WHERE r.id=$1 AND r.symbol=$2", artists::RELEASE_SELECT), &[release_id, &symbol]).map_err(pg_error)?;
            release_row(&row)
        }).transpose()?;
        Ok(Json(json!({"artist":current,"releases":releases,"featured_release":featured,"mode":"paper"})))
    }).await
}

async fn profile(
    State(state): State<PgAppState>,
    headers: HeaderMap,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| {
            let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
            let (id, _) = authenticate(&mut *db, &hash).map_err(api_error)?;
            profile_response(&mut *db, &id)
        })
        .await
}

async fn save_profile(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Json(input): Json<ProfileInput>,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    let name = artists::clean_text(&input.display_name, 80, true, false)?;
    let bio = artists::clean_text(&input.bio, 500, false, true)?;
    state
        .run(move |pool| {
            pg::serializable(&pool, |tx| {
                let (id, _) = authenticate(tx, &hash)?;
                tx.execute(
                    "UPDATE profiles SET display_name=$1,bio=$2 WHERE account_id=$3",
                    &[&name, &bio, &id],
                )?;
                profile_response(tx, &id).map_err(pg::WriteError::Domain)
            })
            .map(|(result, _)| result)
            .map_err(api_error)
        })
        .await
}

async fn register(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Json(input): Json<artists::ArtistInput>,
) -> crate::Result<(StatusCode, Json<Value>)> {
    let hash = crate::accounts::token_hash(&headers)?;
    let (input, serialized) = artists::prepare_artist_input(input)?;
    state.run(move |pool| {
        pg::serializable(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash)?;
            let existing = tx.query_opt("SELECT symbol,registration_json FROM artists WHERE owner_id=$1", &[&id])?;
            if let Some(existing) = existing {
                let symbol: String = existing.try_get(0)?;
                let original: String = existing.try_get(1)?;
                if original != serialized {
                    return Err(pg::WriteError::Domain(conflict("This account already owns an artist profile")));
                }
                let artist = artist(tx, &symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
                return Ok((StatusCode::OK, Json(json!({"artist":artist,"mode":"paper"}))));
            }
            let exists: bool = tx.query_one("SELECT EXISTS(SELECT 1 FROM markets WHERE symbol=$1)", &[&input.symbol])?.get(0);
            if exists {
                return Err(pg::WriteError::Domain(conflict("That symbol is already registered")));
            }
            tx.execute("INSERT INTO markets(symbol,name,genre) VALUES($1,$2,$3)", &[&input.symbol,&input.name,&input.genre])?;
            let created_at = i64::try_from(now()).map_err(|_| pg::WriteError::Domain(internal()))?;
            tx.execute("INSERT INTO artists(symbol,owner_id,username,description,bio,image_url,website_url,music_url,registration_json,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
                &[&input.symbol,&id,&format!("@{}",input.symbol.to_ascii_lowercase()),&input.description,&input.bio,&input.image_url,&input.website_url,&input.music_url,&serialized,&created_at])?;
            let artist = artist(tx, &input.symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
            Ok((StatusCode::CREATED, Json(json!({"artist":artist,"mode":"paper"}))))
        }).map(|(result, _)| result).map_err(api_error)
    }).await
}

async fn update(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<artists::ArtistUpdate>,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    let input = artists::prepare_artist_update(input)?;
    state.run(move |pool| {
        pg::serializable(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash)?;
            let current = artist(tx, &symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
            if current.owner_id.as_deref() != Some(&id) {
                return Err(pg::WriteError::Domain(ApiError(StatusCode::FORBIDDEN, "Only the artist owner can edit this page")));
            }
            if let Some(release_id) = &input.featured_release_id {
                let belongs: bool = tx.query_one("SELECT EXISTS(SELECT 1 FROM releases WHERE id=$1 AND symbol=$2)", &[release_id,&symbol])?.get(0);
                if !belongs {
                    return Err(pg::WriteError::Domain(crate::invalid("Choose a published release from this artist")));
                }
            }
            tx.execute("UPDATE markets SET name=$1,genre=$2 WHERE symbol=$3", &[&input.name,&input.genre,&symbol])?;
            tx.execute("UPDATE artists SET description=$1,bio=$2,image_url=$3,website_url=$4,music_url=$5,featured_release_id=$6 WHERE symbol=$7",
                &[&input.description,&input.bio,&input.image_url,&input.website_url,&input.music_url,&input.featured_release_id,&symbol])?;
            let artist = artist(tx, &symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
            Ok(Json(json!({"artist":artist,"mode":"paper"})))
        }).map(|(result, _)| result).map_err(api_error)
    }).await
}

async fn follow(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<artists::FollowInput>,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| {
            pg::serializable(&pool, |tx| {
                let (id, _) = authenticate(tx, &hash)?;
                let current = artist(tx, &symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
                if input.following && !current.following {
                    let count: i64 = tx
                        .query_one("SELECT COUNT(*) FROM follows WHERE account_id=$1", &[&id])?
                        .get(0);
                    if count >= 500 {
                        return Err(pg::WriteError::Domain(crate::invalid(
                            "You can follow up to 500 artists",
                        )));
                    }
                    let created_at =
                        i64::try_from(now()).map_err(|_| pg::WriteError::Domain(internal()))?;
                    tx.execute(
                        "INSERT INTO follows(account_id,symbol,created_at) VALUES($1,$2,$3)",
                        &[&id, &symbol, &created_at],
                    )?;
                } else if !input.following {
                    tx.execute(
                        "DELETE FROM follows WHERE account_id=$1 AND symbol=$2",
                        &[&id, &symbol],
                    )?;
                }
                let result = artist(tx, &symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
                Ok(Json(
                    json!({"following":result.following,"follower_count":result.follower_count}),
                ))
            })
            .map(|(result, _)| result)
            .map_err(api_error)
        })
        .await
}

async fn publish(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Path(symbol): Path<String>,
    Json(input): Json<artists::ReleaseInput>,
) -> crate::Result<(StatusCode, Json<Value>)> {
    let hash = crate::accounts::token_hash(&headers)?;
    let (input, key, serialized) = artists::prepare_release_input(input)?;
    state.run(move |pool| {
        pg::serializable(&pool, |tx| {
            let (id, _) = authenticate(tx, &hash)?;
            let current = artist(tx, &symbol, Some(&id)).map_err(pg::WriteError::Domain)?;
            if current.owner_id.as_deref() != Some(&id) {
                return Err(pg::WriteError::Domain(ApiError(StatusCode::FORBIDDEN, "Only the artist owner can publish releases")));
            }
            let existing = tx.query_opt("SELECT request_json FROM releases WHERE symbol=$1 AND idempotency_key=$2", &[&symbol,&key])?;
            if let Some(existing) = existing {
                let original: String = existing.try_get(0)?;
                if original != serialized {
                    return Err(pg::WriteError::Domain(conflict("Idempotency key already used for a different release")));
                }
                let row = tx.query_one(&format!("{} WHERE r.symbol=$1 AND r.idempotency_key=$2", artists::RELEASE_SELECT), &[&symbol,&key])?;
                let release = release_row(&row).map_err(pg::WriteError::Domain)?;
                return Ok((StatusCode::OK, Json(json!({"release":release}))));
            }
            let count: i64 = tx.query_one("SELECT COUNT(*) FROM releases WHERE symbol=$1", &[&symbol])?.get(0);
            if count >= 100 {
                return Err(pg::WriteError::Domain(crate::invalid("This artist has reached the 100-release limit")));
            }
            let release = Release {
                id: uuid::Uuid::new_v4().to_string(), symbol: symbol.clone(),
                title: input.title.clone(), description: input.description.clone(),
                preview_url: input.preview_url.clone(), created_at: now(), artist_name: current.name,
            };
            let created_at = i64::try_from(release.created_at).map_err(|_| pg::WriteError::Domain(internal()))?;
            tx.execute("INSERT INTO releases(id,symbol,title,description,preview_url,created_at,idempotency_key,request_json) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
                &[&release.id,&release.symbol,&release.title,&release.description,&release.preview_url,&created_at,&key,&serialized])?;
            Ok((StatusCode::CREATED, Json(json!({"release":release}))))
        }).map(|(result, _)| result).map_err(api_error)
    }).await
}

async fn feed(State(state): State<PgAppState>, headers: HeaderMap) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state.run(move |pool| {
        let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
        let (id, _) = authenticate(&mut *db, &hash).map_err(api_error)?;
        let rows = db.query(&format!("{ARTIST_SELECT} WHERE EXISTS(SELECT 1 FROM follows f WHERE f.symbol=a.symbol AND f.account_id=$2){}", artists::ARTIST_ORDER), &[&Some(id.as_str()), &id]).map_err(pg_error)?;
        let following = rows.iter().map(artist_row).collect::<crate::Result<Vec<_>>>()?;
        let rows = db.query(&format!("{} WHERE EXISTS(SELECT 1 FROM follows f WHERE f.symbol=r.symbol AND f.account_id=$1) ORDER BY r.seq DESC LIMIT 100", artists::RELEASE_SELECT), &[&id]).map_err(pg_error)?;
        let releases = rows.iter().map(release_row).collect::<crate::Result<Vec<_>>>()?;
        Ok(Json(json!({"following":following,"releases":releases})))
    }).await
}
