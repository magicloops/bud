//! Runtime browser commands use the same authenticated socket as other terminal commands.
use clap::Args;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::path::PathBuf;

const SOURCE_BYTES: usize = 64 * 1024;

#[derive(Debug, Args, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[command(
    after_help = "Exit 5 (PENDING) means the turn is parked. Stop the script. Bud resumes separately after browser control returns."
)]
pub struct Handoff {
    /// Tell the user what you need. Never include credentials or codes.
    #[arg(long)]
    pub reason: String,
    /// Emit the receipt as JSON on stderr.
    #[arg(long)]
    #[serde(skip)]
    pub json: bool,
}

impl Handoff {
    pub(crate) fn valid(&self) -> bool {
        !self.reason.trim().is_empty()
            && self.reason.encode_utf16().count() <= 500
            && !self.reason.contains('\0')
    }
}

#[derive(Debug, Args, Clone)]
#[command(
    after_help = "Example: printf 'await browser.tabs.list()' | bud browser exec --file - --json\nScreenshot: await repl.emitImage(await tab.screenshot())\nExits: 0 complete, 1 failed, 2 usage, 3 denied, 4 unavailable, 6 unknown. Check bud receipt before retrying an uncertain action."
)]
pub struct Exec {
    /// Read one JavaScript cell from this UTF-8 file, or - for stdin (64 KiB maximum).
    #[arg(long)]
    file: PathBuf,
    /// Short description of the intended action.
    #[arg(long, default_value = "Run browser script")]
    summary: String,
    /// Emit one JSON result. Errors go to stderr.
    #[arg(long)]
    pub json: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Cell {
    code: String,
    summary: String,
}

impl Exec {
    pub(crate) fn cell(self) -> io::Result<Cell> {
        let input: Box<dyn Read> = if self.file.as_os_str() == "-" {
            Box::new(io::stdin())
        } else {
            Box::new(std::fs::File::open(self.file)?)
        };
        let mut code = String::new();
        input
            .take(SOURCE_BYTES as u64 + 1)
            .read_to_string(&mut code)?;
        let cell = Cell {
            code,
            summary: self.summary.trim().to_owned(),
        };
        if !cell.valid() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(cell)
    }
}

impl Cell {
    pub(crate) fn valid(&self) -> bool {
        !self.code.trim().is_empty()
            && self.code.len() <= SOURCE_BYTES
            && !self.summary.trim().is_empty()
            && self.summary.encode_utf16().count() <= 200
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BrowserOutput {
    action: String,
    ok: bool,
    outcome: String,
    error: Option<String>,
    data: Value,
}

fn printable(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}

impl BrowserOutput {
    pub(crate) fn render(&self, as_json: bool, request_id: &str) -> i32 {
        if self.action != "exec" {
            return 4;
        }
        let mut result = json!(self);
        result["request_id"] = json!(request_id);
        let text = self.data["text"].as_str().unwrap_or("");
        if !self.ok || self.outcome != "completed" {
            let code = self.error.as_deref().unwrap_or("browser_cell_failed");
            let (exit,next) = match code {
                "browser_unavailable" | "browser_repl_unsupported" => (4, "Check the default machine's browser add-on and connection."),
                "browser_private_or_paused" | "browser_authority_lost" => (3, "Wait for browser control to return, then inspect the page."),
                _ if self.outcome == "unknown" => (6, "Check bud receipt and inspect browser state before retrying."),
                _ => (1, "Inspect the cell and browser state before retrying. Partial effects are possible."),
            };
            if as_json {
                result["code"] = json!(code);
                result["next"] = json!(next);
                eprintln!("{result}");
            } else {
                eprintln!("{}: {next} {request_id}", printable(code));
                if let Some(error) = self.data["error"].as_str() {
                    eprintln!("{}", printable(error));
                }
                if !text.is_empty() {
                    eprintln!("{}", printable(text));
                }
            }
            return exit;
        }
        let mut out = io::stdout().lock();
        let written = if as_json {
            writeln!(out, "{result}")
        } else {
            if self.data["truncated"] == true {
                eprintln!("Browser output truncated. Use --json for the artifact reference.");
            }
            if self.data["runtime_reset"] == true {
                eprintln!("Browser runtime reset. Reacquire tab handles.");
            }
            if let Some(images) = self.data["images"].as_array().filter(|v| !v.is_empty()) {
                eprintln!("{} screenshot(s) attached to the turn.", images.len());
            }
            write!(out, "{}", printable(text))
        };
        if written.is_ok() {
            0
        } else {
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_source_is_byte_bounded_and_display_filters_control_sequences() {
        let mut cell = Cell {
            code: "é".repeat(SOURCE_BYTES / 2),
            summary: "Inspect".into(),
        };
        assert!(cell.valid());
        cell.code.push('!');
        assert!(!cell.valid());
        cell.code = " \n".into();
        assert!(!cell.valid());
        assert_eq!(printable("a\x1b[2J\nb\tc"), "a[2J\nb\tc");
    }
}
