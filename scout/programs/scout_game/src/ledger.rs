//! Pure state-transition rules for enrollment and badge minting. No accounts,
//! CPIs or clock access, so every rule is unit-tested on plain structs.

use anchor_lang::prelude::*;

use crate::error::GameError;
use crate::state::{Badge, BadgeKind, Player, Season, Startup};

/// Default free badges per player per season.
pub const DEFAULT_FREE_BADGE_LIMIT: u64 = 2;

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b)
        .ok_or_else(|| GameError::MathOverflow.into())
}

pub fn check_active(season: &Season, now: i64) -> Result<()> {
    require!(
        season.starts_at <= now && now < season.ends_at,
        GameError::SeasonNotActive
    );
    Ok(())
}

/// Checks startup and player badge invariants after every mutation.
pub fn check_invariants(season: &Season, startup: Option<&Startup>, player: &Player) -> Result<()> {
    require!(
        player.free_badges_used <= season.free_badge_limit,
        GameError::InvariantViolated
    );
    if let Some(startup) = startup {
        let total = add(startup.free_badges, startup.extra_badges)?;
        require!(total == startup.badge_count, GameError::InvariantViolated);
    }
    Ok(())
}

/// Registers a newly created player in an active, unpaused season.
pub fn enroll(season: &mut Season, player: &mut Player, now: i64) -> Result<()> {
    require!(!season.enrollment_paused, GameError::EnrollmentPaused);
    check_active(season, now)?;
    season.players = add(season.players, 1)?;
    player.free_badges_used = 0;
    player.extra_badges_used = 0;
    player.enrolled_at = now;
    check_invariants(season, None, player)
}

/// Mints a free badge for `player` on `startup`.
pub fn back(
    season: &mut Season,
    startup: &mut Startup,
    player: &mut Player,
    badge: &mut Badge,
    now: i64,
    slot: u64,
) -> Result<u64> {
    require!(!season.backing_paused, GameError::BackingPaused);
    check_active(season, now)?;
    require!(startup.backing_enabled, GameError::StartupNotOpen);
    require!(
        player.free_badges_used < season.free_badge_limit,
        GameError::FreeBadgeLimitReached
    );

    let number = add(startup.badge_count, 1)?;
    startup.badge_count = number;
    startup.free_badges = add(startup.free_badges, 1)?;
    player.free_badges_used = add(player.free_badges_used, 1)?;
    season.free_badges = add(season.free_badges, 1)?;

    badge.season_id = season.season_id;
    badge.number = number;
    badge.kind = BadgeKind::Free;
    badge.backed_at = now;
    badge.backed_slot = slot;

    check_invariants(season, Some(startup), player)?;
    Ok(number)
}

/// Mints an extra (bought) badge for `player` on `startup`. Caller must have
/// verified the `extra_approver` signature against `Config`.
pub fn back_extra(
    season: &mut Season,
    startup: &mut Startup,
    player: &mut Player,
    badge: &mut Badge,
    now: i64,
    slot: u64,
) -> Result<u64> {
    require!(season.extra_badges_enabled, GameError::ExtraBadgesDisabled);
    require!(!season.backing_paused, GameError::BackingPaused);
    check_active(season, now)?;
    require!(startup.backing_enabled, GameError::StartupNotOpen);
    require!(
        player.free_badges_used >= season.free_badge_limit,
        GameError::FreeBadgesRemaining
    );

    let number = add(startup.badge_count, 1)?;
    startup.badge_count = number;
    startup.extra_badges = add(startup.extra_badges, 1)?;
    player.extra_badges_used = add(player.extra_badges_used, 1)?;
    season.extra_badges = add(season.extra_badges, 1)?;

    badge.season_id = season.season_id;
    badge.number = number;
    badge.kind = BadgeKind::Bought;
    badge.backed_at = now;
    badge.backed_slot = slot;

    check_invariants(season, Some(startup), player)?;
    Ok(number)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000;
    const SLOT: u64 = 42;

    fn season() -> Season {
        Season {
            season_id: 1,
            starts_at: 100,
            ends_at: 2_000,
            free_badge_limit: DEFAULT_FREE_BADGE_LIMIT,
            enrollment_paused: false,
            backing_paused: false,
            extra_badges_enabled: false,
            players: 0,
            free_badges: 0,
            extra_badges: 0,
            bump: 255,
        }
    }

    fn startup(id: u8) -> Startup {
        Startup {
            startup_id: [id; 32],
            backing_enabled: true,
            badge_count: 0,
            free_badges: 0,
            extra_badges: 0,
            registered_at: 50,
            bump: 255,
        }
    }

    fn blank_player(id: u8) -> Player {
        Player {
            season: Pubkey::default(),
            wallet: Pubkey::new_from_array([id; 32]),
            enrollment_id: [id; 32],
            free_badges_used: 0,
            extra_badges_used: 0,
            enrolled_at: 0,
            bump: 255,
        }
    }

    fn blank_badge() -> Badge {
        Badge {
            startup: Pubkey::default(),
            wallet: Pubkey::default(),
            season_id: 0,
            number: 0,
            kind: BadgeKind::Free,
            backed_at: 0,
            backed_slot: 0,
            bump: 255,
        }
    }

    fn fails<T: std::fmt::Debug>(result: Result<T>, error: GameError) {
        assert_eq!(result.unwrap_err(), error.into());
    }

    #[test]
    fn free_badge_limit_and_extra_path() {
        let mut s = season();
        let mut p = blank_player(1);
        enroll(&mut s, &mut p, NOW).unwrap();
        assert_eq!(s.players, 1);
        assert_eq!(p.enrolled_at, NOW);

        let mut st1 = startup(1);
        let mut st2 = startup(2);
        let mut st3 = startup(3);
        let mut b1 = blank_badge();
        let mut b2 = blank_badge();
        let mut b3 = blank_badge();

        // Extra badge refused while disabled and while free badges remain.
        fails(
            back_extra(&mut s, &mut st1, &mut p, &mut b1, NOW, SLOT),
            GameError::ExtraBadgesDisabled,
        );
        s.extra_badges_enabled = true;
        fails(
            back_extra(&mut s, &mut st1, &mut p, &mut b1, NOW, SLOT),
            GameError::FreeBadgesRemaining,
        );
        s.extra_badges_enabled = false;

        // First two free badges succeed.
        assert_eq!(
            back(&mut s, &mut st1, &mut p, &mut b1, NOW, SLOT).unwrap(),
            1
        );
        assert_eq!(b1.kind, BadgeKind::Free);
        assert_eq!(b1.number, 1);
        assert_eq!(b1.backed_at, NOW);
        assert_eq!(b1.backed_slot, SLOT);
        assert_eq!(b1.season_id, 1);

        assert_eq!(
            back(&mut s, &mut st2, &mut p, &mut b2, NOW + 1, SLOT + 1).unwrap(),
            1
        );
        assert_eq!(p.free_badges_used, 2);
        assert_eq!(s.free_badges, 2);

        // Third free badge fails.
        fails(
            back(&mut s, &mut st3, &mut p, &mut b3, NOW + 2, SLOT + 2),
            GameError::FreeBadgeLimitReached,
        );

        // Extra badge fails while disabled, succeeds once enabled.
        fails(
            back_extra(&mut s, &mut st3, &mut p, &mut b3, NOW + 2, SLOT + 2),
            GameError::ExtraBadgesDisabled,
        );
        s.extra_badges_enabled = true;
        assert_eq!(
            back_extra(&mut s, &mut st3, &mut p, &mut b3, NOW + 3, SLOT + 3).unwrap(),
            1
        );
        assert_eq!(b3.kind, BadgeKind::Bought);
        assert_eq!(p.extra_badges_used, 1);
        assert_eq!(s.extra_badges, 1);
        assert_eq!(st3.badge_count, 1);
        assert_eq!(st3.extra_badges, 1);
        assert_eq!(st3.free_badges, 0);
    }

    #[test]
    fn season_boundaries_and_pauses() {
        let mut s = season();
        let mut p = blank_player(1);
        let mut st = startup(1);
        let mut b = blank_badge();

        // Before start
        fails(enroll(&mut s, &mut p, 99), GameError::SeasonNotActive);
        // At exact start
        enroll(&mut s, &mut p, 100).unwrap();
        // At exact end (half-open [starts_at, ends_at))
        fails(
            back(&mut s, &mut st, &mut p, &mut b, 2_000, SLOT),
            GameError::SeasonNotActive,
        );
        // One second before end
        back(&mut s, &mut st, &mut p, &mut b, 1_999, SLOT).unwrap();

        // Pauses
        s.enrollment_paused = true;
        fails(
            enroll(&mut s, &mut blank_player(2), NOW),
            GameError::EnrollmentPaused,
        );
        s.backing_paused = true;
        fails(
            back(
                &mut s,
                &mut startup(2),
                &mut p,
                &mut blank_badge(),
                NOW,
                SLOT,
            ),
            GameError::BackingPaused,
        );
        s.backing_paused = false;

        // Closed startup
        let mut closed = startup(3);
        closed.backing_enabled = false;
        fails(
            back(&mut s, &mut closed, &mut p, &mut blank_badge(), NOW, SLOT),
            GameError::StartupNotOpen,
        );
    }

    #[test]
    fn overflow_and_invariant_checks() {
        let mut s = season();
        let mut p = blank_player(1);
        enroll(&mut s, &mut p, NOW).unwrap();
        let mut st = startup(1);
        st.badge_count = u64::MAX;
        fails(
            back(&mut s, &mut st, &mut p, &mut blank_badge(), NOW, SLOT),
            GameError::MathOverflow,
        );

        let mut bad_st = startup(2);
        bad_st.free_badges = 1;
        bad_st.badge_count = 0;
        fails(
            back(&mut s, &mut bad_st, &mut p, &mut blank_badge(), NOW, SLOT),
            GameError::InvariantViolated,
        );
    }

    #[test]
    fn random_histories_match_reference_model() {
        const PLAYERS: usize = 6;
        const STARTUPS: usize = 5;
        for seed in 1..=50u64 {
            let mut rng = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let mut next = |limit: u64| {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                rng % limit
            };
            let mut s = season();
            let mut players: Vec<Player> =
                (0..PLAYERS).map(|i| blank_player(i as u8 + 1)).collect();
            for p in &mut players {
                enroll(&mut s, p, NOW).unwrap();
            }
            let mut startups: Vec<Startup> = (0..STARTUPS).map(|i| startup(i as u8 + 1)).collect();
            let mut badges: Vec<Vec<Option<Badge>>> = vec![vec![None; STARTUPS]; PLAYERS];

            for step in 0..100u64 {
                if step == 40 {
                    s.extra_badges_enabled = true;
                }
                let p_idx = next(PLAYERS as u64) as usize;
                let st_idx = next(STARTUPS as u64) as usize;
                if badges[p_idx][st_idx].is_some() {
                    continue;
                }
                let use_extra = next(2) == 1;
                let mut b = blank_badge();
                let res = if use_extra {
                    back_extra(
                        &mut s,
                        &mut startups[st_idx],
                        &mut players[p_idx],
                        &mut b,
                        NOW + step as i64,
                        SLOT + step,
                    )
                } else {
                    back(
                        &mut s,
                        &mut startups[st_idx],
                        &mut players[p_idx],
                        &mut b,
                        NOW + step as i64,
                        SLOT + step,
                    )
                };
                if res.is_ok() {
                    badges[p_idx][st_idx] = Some(b);
                }
            }

            // Verify every startup's badge numbers form 1..=badge_count without gaps.
            let mut total_free = 0u64;
            let mut total_extra = 0u64;
            for (st_idx, st) in startups.iter().enumerate() {
                let mut nums: Vec<u64> = badges
                    .iter()
                    .filter_map(|row| row[st_idx].as_ref().map(|b| b.number))
                    .collect();
                nums.sort_unstable();
                let expected: Vec<u64> = (1..=st.badge_count).collect();
                assert_eq!(nums, expected, "seed {seed} startup {st_idx}");
                assert_eq!(st.free_badges + st.extra_badges, st.badge_count);
                total_free += st.free_badges;
                total_extra += st.extra_badges;
            }
            assert_eq!(s.free_badges, total_free);
            assert_eq!(s.extra_badges, total_extra);
            for p in &players {
                assert!(p.free_badges_used <= s.free_badge_limit);
            }
        }
    }
}
