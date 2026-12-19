//! Location, place and health commands share bounded, operation-specific arguments
//! between clap, structured stdin and the local socket.
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Read;

const HELP: &str = "Use --file - instead of flags or IDs for one JSON object on stdin. Use --json for pipelines. Requires an approved machine and a running turn. Exits: 0 success, 1 failure, 2 usage, 3 denied, 4 unavailable, 6 unknown outcome.";

// serde_json serializes a non-finite float as null, which would turn
// invalid nearby coordinates into a request for the user's latest fix.
fn finite(input: &str) -> Result<f64, &'static str> {
    input
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .ok_or("expected a finite number")
}

#[derive(Debug, Clone, Subcommand, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
pub enum Location {
    /// Last known position, age and accuracy. Does not wake the phone.
    #[command(after_help = format!("Example: bud location recent --json\n{HELP}"))]
    Recent {},
    /// Observations in time order. Use ISO timestamps with a zone, at most 31 days apart.
    #[command(after_help = format!("Example: bud location timeline --from 2026-12-01T00:00:00Z --to 2026-12-02T00:00:00Z --kind points\n{HELP}"))]
    Timeline {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
        #[arg(long, value_parser = ["visits","points","all"])]
        kind: Option<String>,
        #[arg(long)]
        limit: Option<u16>,
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Merged visits, newest first by default.
    #[command(after_help = format!("Example: bud location visits --from 2026-12-01T00:00:00Z --to 2026-12-02T00:00:00Z --order asc\n{HELP}"))]
    Visits {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
        #[arg(long, value_parser = ["asc","desc"])]
        order: Option<String>,
        #[arg(long)]
        limit: Option<u16>,
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Nearest observation to a visible contact's first detection. Needs both grants.
    #[command(after_help = format!("Example: bud location context CONTACT_ID --from 2026-12-01T00:00:00Z --to 2026-12-02T00:00:00Z\n{HELP}"))]
    Context {
        contact_id: Option<String>,
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
    },
}

#[derive(Debug, Clone, Subcommand, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
pub enum Places {
    /// List the owner's saved places.
    #[command(after_help = format!("Example: bud places list --limit 20 --json\n{HELP}"))]
    List {
        #[arg(long)]
        limit: Option<u16>,
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Send a coordinate and filters to Geoapify. Defaults to the last known reading.
    #[command(after_help = format!("Example: bud places nearby --visit-id VISIT_ID --category catering.cafe --radius-m 150\n{HELP}"))]
    Nearby {
        #[arg(long)]
        visit_id: Option<String>,
        #[arg(long, allow_negative_numbers = true, value_parser = finite)]
        latitude: Option<f64>,
        #[arg(long, allow_negative_numbers = true, value_parser = finite)]
        longitude: Option<f64>,
        #[arg(long, value_parser = finite)]
        radius_m: Option<f64>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[arg(long = "category")]
        categories: Vec<String>,
        #[arg(long)]
        text: Option<String>,
    },
    /// Send a candidate place ID to Geoapify for details and hours.
    #[command(after_help = format!("Example: bud places details PLACE_ID --json\n{HELP}"))]
    Details { place_id: Option<String> },
    /// Create a saved place. Needs separate owner permission. Reconcile lost replies with bud receipt.
    #[command(after_help = format!("Example: bud places save --name Office --visit-id VISIT_ID\n{HELP}"))]
    Save {
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        visit_id: Option<String>,
        #[arg(long, allow_negative_numbers = true, value_parser = finite)]
        latitude: Option<f64>,
        #[arg(long, allow_negative_numbers = true, value_parser = finite)]
        longitude: Option<f64>,
        #[arg(long, value_parser = finite)]
        radius_m: Option<f64>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        address: Option<String>,
    },
}

#[derive(Debug, Clone, Subcommand, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
pub enum Health {
    /// Workouts by inclusive start time, up to 366 days. Default page size 50.
    #[command(after_help = format!("Example: bud health workouts --from 2026-12-01T00:00:00Z --to 2026-12-08T00:00:00Z --activity-type running --order desc --json\n{HELP}"))]
    Workouts {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
        #[arg(long)]
        activity_type: Option<String>,
        #[arg(long, value_parser = ["asc", "desc"])]
        order: Option<String>,
        #[arg(long)]
        limit: Option<u16>,
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Sleep by local night (noon to noon). Up to 92 days, 1–31 nights per page, default 14.
    #[command(after_help = format!("Example: bud health sleep --from 2026-12-01T12:00:00Z --to 2026-12-07T12:00:00Z --timezone Europe/London --json\n{HELP}"))]
    Sleep {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
        /// IANA time zone. Defaults to UTC.
        #[arg(long)]
        timezone: Option<String>,
        #[arg(long)]
        limit: Option<u16>,
        #[arg(long)]
        cursor: Option<String>,
    },
}

impl Health {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Value)> {
        let op = match self {
            Self::Workouts { .. } => "health.workouts",
            Self::Sleep { .. } => "health.sleep",
        };
        arguments(op, json!(self), file)
    }
}

impl Location {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Value)> {
        let op = match self {
            Self::Recent {} => "location.recent",
            Self::Timeline { .. } => "location.timeline",
            Self::Visits { .. } => "location.visits",
            Self::Context { .. } => "location.context",
        };
        arguments(op, json!(self), file)
    }
}

impl Places {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Value)> {
        let op = match self {
            Self::List { .. } => "places.list",
            Self::Nearby { .. } => "places.nearby",
            Self::Details { .. } => "places.details",
            Self::Save { .. } => "places.save",
        };
        arguments(op, json!(self), file)
    }
}

fn arguments(
    op: &'static str,
    mut parsed: Value,
    file: Option<String>,
) -> Option<(&'static str, Value)> {
    let mut args = parsed.get_mut(op.split_once('.')?.1)?.take();
    args.as_object_mut()?.retain(|_, v| !v.is_null());
    if let Some(path) = file {
        if path != "-" || args != json!({}) {
            return None;
        }
        let mut bytes = vec![];
        std::io::stdin()
            .lock()
            .take(4097)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > 4096 {
            return None;
        }
        args = serde_json::from_slice(&bytes).ok()?;
    }
    valid(op, &args).then_some((op, args))
}

pub(crate) fn valid(op: &str, args: &Value) -> bool {
    let Some((group, name)) = op.split_once('.') else {
        return false;
    };
    let Some(fields) = args.as_object() else {
        return false;
    };
    if fields.values().any(Value::is_null) {
        return false;
    }
    let tagged = json!({(name): args});
    let typed = match group {
        "health" => serde_json::from_value::<Health>(tagged).is_ok(),
        "location" => serde_json::from_value::<Location>(tagged).is_ok(),
        "places" => serde_json::from_value::<Places>(tagged).is_ok(),
        _ => false,
    };
    let text = |key: &str, max| {
        args[key].as_str().is_some_and(|s| {
            !s.trim().is_empty() && s.encode_utf16().count() <= max && !s.contains('\0')
        })
    };
    let between =
        |key: &str, min, max| args[key].as_f64().is_some_and(|v| (min..=max).contains(&v));
    if !typed
        || fields.contains_key("limit") && !between("limit", 1., 200.)
        || fields.contains_key("cursor") && !text("cursor", 512)
    {
        return false;
    }
    let time = || text("from", 48) && text("to", 48);
    match op {
        "health.workouts" => {
            time()
                && matches!(args["order"].as_str(), None | Some("asc" | "desc"))
                && (!fields.contains_key("activity_type") || text("activity_type", 64))
        }
        "health.sleep" => {
            time()
                && (!fields.contains_key("limit") || between("limit", 1., 31.))
                && (!fields.contains_key("timezone") || text("timezone", 64))
        }
        "location.timeline" => {
            time()
                && matches!(
                    args["kind"].as_str(),
                    None | Some("all" | "visits" | "points")
                )
        }
        "location.visits" => {
            time() && matches!(args["order"].as_str(), None | Some("asc" | "desc"))
        }
        "location.context" => {
            time()
                && args["contact_id"]
                    .as_str()
                    .is_some_and(|v| crate::cli::request_id(v).is_ok())
        }
        "location.recent" | "places.list" => true,
        "places.details" => text("place_id", 512),
        "places.nearby" | "places.save" => {
            let coords = fields.contains_key("latitude") || fields.contains_key("longitude");
            let visit = fields.contains_key("visit_id");
            if coords
                && (visit || !between("latitude", -90., 90.) || !between("longitude", -180., 180.))
                || visit && !text("visit_id", 64)
            {
                return false;
            }
            if op == "places.save" {
                (coords || visit)
                    && text("name", 120)
                    && (!fields.contains_key("radius_m") || between("radius_m", 50., 2000.))
                    && (!fields.contains_key("note") || text("note", 500))
                    && (!fields.contains_key("address") || text("address", 300))
            } else {
                (!fields.contains_key("radius_m") || between("radius_m", 30., 1000.))
                    && (!fields.contains_key("text") || text("text", 100))
                    && args["categories"].as_array().is_none_or(|a| a.len() <= 20)
            }
        }
        _ => false,
    }
}

pub(crate) fn error(code: &str) -> Option<(i32, &'static str)> {
    Some(match code {
        "data_invalid_arguments" | "invalid_place" | "invalid_query" => (
            2,
            "Check the subcommand help and supply one valid set of arguments.",
        ),
        "invalid_timezone" => (2, "Provide an IANA timezone such as America/Los_Angeles."),
        "invalid_time_window" => (
            2,
            "Use ISO timestamps with a timezone within the command’s date range.",
        ),
        "history_outside_grant" => (3, "Choose a range within approved history."),
        "place_save_required" => (
            3,
            "The owner can enable saving places for this Bud in Data sources.",
        ),
        "no_recent_location" | "visit_not_found" => {
            (1, "No matching observation in approved history.")
        }
        "place_lookup_unavailable" => (4, "Place lookup is not configured."),
        "place_lookup_failed" => (
            1,
            "The provider failed or the daily lookup limit was reached.",
        ),
        "place_limit_reached" => (1, "The owner has reached the saved place limit."),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn health_inputs_are_operation_specific() {
        let mut args = json!({"from":"2026-10-01T00:00Z","to":"2026-10-02T00:00Z","order":"desc"});
        assert!(valid("health.workouts", &args));
        assert!(!valid("health.sleep", &args));
        args.as_object_mut().unwrap().remove("order");
        args["timezone"] = json!("UTC");
        assert!(valid("health.sleep", &args));
        assert!(!valid("health.workouts", &args));
        args["limit"] = json!(32);
        assert!(!valid("health.sleep", &args));
        args["limit"] = json!(1);
        args["owner"] = json!("other");
        assert!(!valid("health.sleep", &args));
    }

    #[test]
    fn scoped_inputs() {
        assert!(finite("NaN").is_err());
        assert!(finite("1e999").is_err());
        assert!(valid("places.nearby", &json!({})));
        assert!(valid("location.recent", &json!({})));
        assert!(!valid("location.recent", &json!({"owner":"a"})));
        assert!(!valid("places.save", &json!({"name":"Test"})));
        assert!(valid("places.save", &json!({"name":"Test","visit_id":"v"})));
        assert!(!valid(
            "places.nearby",
            &json!({"visit_id":"v","latitude":0,"longitude":0})
        ));
        assert!(!valid(
            "location.visits",
            &json!({"from":"a","to":"b","limit":201})
        ));
        assert!(!valid("location.timeline", &json!({"from":null,"to":"b"})));
    }
}
