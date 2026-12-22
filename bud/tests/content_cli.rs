//! Control the exact point of acknowledgement and response loss at the Unix socket.
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::Command,
    time::timeout,
};

const ID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn cli(dir: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_bud"));
    command
        .env("BUD_CLI_SOCKET", dir.join("socket"))
        .args(["content", "--json"])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

async fn request(server: &UnixListener) -> (UnixStream, Value) {
    let (mut socket, _) = server.accept().await.unwrap();
    let len = socket.read_u32().await.unwrap();
    let mut bytes = vec![0; len as usize];
    socket.read_exact(&mut bytes).await.unwrap();
    (socket, serde_json::from_slice(&bytes).unwrap())
}

async fn reply(socket: &mut UnixStream, body: Value) {
    let bytes = body.to_string();
    socket.write_u32(bytes.len() as u32).await.unwrap();
    socket.write_all(bytes.as_bytes()).await.unwrap();
}

async fn empty(server: &UnixListener, can_publish: bool) {
    let (mut socket, input) = request(server).await;
    assert_eq!(input["operation"], "content.read");
    reply(&mut socket,json!({"version":13,"code":null,"result":{
        "kind":"content","operation":"read","ok":true,"commit":null,"files":[],
        "context_id":"a".repeat(64),"scope":{"bud_id":"bud","thread_id":"thread","session_id":"session","machine_id":"machine"},
        "can_publish":can_publish,"mirror_state":"empty","offset":0,"next_offset":null
    }})).await;
}

#[tokio::test]
async fn publication_saves_receipt_before_dispatch_and_keeps_later_edits() {
    let test = async {
        for lost in [false, true] {
            let tmp = tempfile::tempdir_in("/tmp").unwrap();
            let dir = tmp.path();
            let server = UnixListener::bind(dir.join("socket")).unwrap();
            let checkout = cli(dir, &["checkout"]).spawn().unwrap();
            empty(&server, true).await;
            let result = checkout.wait_with_output().await.unwrap();
            let info: Value = serde_json::from_slice(&result.stdout).unwrap();
            let draft = Path::new(info["draft"].as_str().unwrap());
            let pending = draft.with_file_name("pending");
            std::fs::write(draft.join("BUD.md"), "one").unwrap();
            let publish = || {
                let mut cmd = cli(dir, &["publish", "-m", "Test"]);
                cmd.current_dir(draft);
                cmd
            };
            let child = publish().spawn().unwrap();
            empty(&server, true).await;
            let (mut socket, input) = request(&server).await;
            assert_eq!(input["args"]["changes"][0]["content_base64"], "b25l");
            assert_eq!(input["args"]["expected_context"], "a".repeat(64));
            reply(&mut socket, json!({"version":13,"request_id":ID})).await;
            assert_eq!(socket.read_u8().await.unwrap(), 1);
            assert_eq!(std::fs::read_to_string(&pending).unwrap(), ID);
            let second = publish().output().await.unwrap();
            assert_eq!(second.status.code(), Some(1));
            std::fs::write(draft.join("BUD.md"), "two").unwrap();
            if !lost {
                reply(&mut socket,json!({"version":13,"code":null,"request_id":ID,"result":{
                    "kind":"content","operation":"publish","ok":true,"commit":"b".repeat(40),"parent":null,"change_count":1
                }})).await;
            }
            drop(socket);
            let output = child.wait_with_output().await.unwrap();
            assert_eq!(output.status.code(), Some(if lost { 6 } else { 0 }));
            assert_eq!(pending.exists(), lost);
            drop(server);
            let diff = cli(dir, &["diff"])
                .current_dir(draft)
                .output()
                .await
                .unwrap();
            let status: Value = serde_json::from_slice(&diff.stdout).unwrap();
            let patch = status["changes"][0]["diff"].as_str().unwrap();
            assert!(patch.contains("+two"));
            if lost {
                assert!(output.stdout.is_empty());
                assert_eq!(status["pending_request_id"], ID);
                let retry = publish().output().await.unwrap();
                assert_eq!(retry.status.code(), Some(6));
                assert_eq!(
                    serde_json::from_slice::<Value>(&retry.stderr).unwrap()["request_id"],
                    ID
                );
            } else {
                assert!(patch.contains("-one"));
                assert_eq!(status["commit"], "b".repeat(40));
            }
        }
    };
    timeout(Duration::from_secs(15), test).await.unwrap()
}

#[tokio::test]
async fn broken_paged_read_never_writes_a_prefix() {
    let test = async {
        let tmp = tempfile::tempdir_in("/tmp").unwrap();
        let server = UnixListener::bind(tmp.path().join("socket")).unwrap();
        let child = cli(tmp.path(), &["read", "BUD.md"]).spawn().unwrap();
        let sha = "b".repeat(40);
        for i in 0..2 {
            let (mut socket, input) = request(&server).await;
            if i == 1 {
                assert_eq!(
                    input["args"],
                    json!({"commit":sha,"offset":1,"path":"BUD.md"})
                );
            }
            reply(&mut socket,json!({"version":13,"code":null,"result":{"kind":"content","operation":"read",
                "context_id":"a".repeat(64),"ok":true,"commit":sha,"path":"BUD.md","content_base64":"YQ==",
                "size":2,"sha256":"0".repeat(64),"executable":false,"offset":i,"next_offset":(i==0).then_some(1)
            }})).await;
        }
        let output = child.wait_with_output().await.unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8(output.stderr)
            .unwrap()
            .contains("content mismatch"));
    };
    timeout(Duration::from_secs(15), test).await.unwrap()
}

#[tokio::test]
async fn edit_rechecks_permission_before_spawn_and_retains_unexpected_siblings() {
    let test = async {
        for allowed in [false, true] {
            let tmp = tempfile::tempdir_in("/tmp").unwrap();
            let server = UnixListener::bind(tmp.path().join("socket")).unwrap();
            let child = cli(
                tmp.path(),
                &[
                    "edit",
                    "-m",
                    "Test",
                    "--",
                    "sh",
                    "-c",
                    "echo keep > ../note",
                ],
            )
            .spawn()
            .unwrap();
            empty(&server, true).await;
            empty(&server, allowed).await;
            let output = child.wait_with_output().await.unwrap();
            let result: Value = serde_json::from_slice(if allowed {
                &output.stdout
            } else {
                &output.stderr
            })
            .unwrap();
            let draft = Path::new(result["draft"].as_str().unwrap());
            assert!(draft.is_dir());
            let note = draft.with_file_name("note");
            if allowed {
                assert!(output.status.success());
                assert_eq!(result["unchanged"], true);
                assert_eq!(std::fs::read_to_string(note).unwrap(), "keep\n");
            } else {
                assert_eq!(output.status.code(), Some(3));
                assert!(!note.exists());
            }
        }
    };
    timeout(Duration::from_secs(10), test).await.unwrap()
}
