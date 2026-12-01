-- Post-migration checks for 0072_fancy_hardball.sql (phase 2a: machine and Bud split).
--
-- Run after the migration, on the local copy during development and on
-- production after the deploy:
--   psql "$DATABASE_URL" -f plan/bud-agent-architecture/phase-2a-post-migration-checks.sql
--
-- Every row is one check. `problems` must be 0 on every row except the last
-- block, which reports counts to compare with the numbers taken beforehand.

SELECT 'machine without an owner' AS check, count(*) AS problems FROM machine WHERE created_by_user_id IS NULL
UNION ALL SELECT 'bud without an owner', count(*) FROM bud WHERE created_by_user_id IS NULL
UNION ALL SELECT 'thread without an owner', count(*) FROM thread WHERE created_by_user_id IS NULL
UNION ALL SELECT 'thread whose bud is missing', count(*) FROM thread t WHERE NOT EXISTS (SELECT 1 FROM bud b WHERE b.bud_id = t.bud_id)
UNION ALL SELECT 'thread owned by someone other than its bud''s owner', count(*) FROM thread t JOIN bud b ON b.bud_id = t.bud_id WHERE b.created_by_user_id <> t.created_by_user_id
UNION ALL SELECT 'bud id that is also a machine id', count(*) FROM bud b JOIN machine m ON m.machine_id = b.bud_id
UNION ALL SELECT 'bud without an origin machine', count(*) FROM bud WHERE origin_machine_id IS NULL
-- A Bud made for its machine's owner has exactly one grant, and it is the default.
UNION ALL SELECT 'owner''s bud without exactly one default grant', count(*) FROM bud b JOIN machine m ON m.machine_id = b.origin_machine_id AND m.created_by_user_id = b.created_by_user_id
  WHERE (SELECT count(*) FROM bud_machine g WHERE g.bud_id = b.bud_id AND g.is_default) <> 1
UNION ALL SELECT 'bud with more than one default grant', count(*) FROM (SELECT bud_id FROM bud_machine WHERE is_default GROUP BY bud_id HAVING count(*) > 1) d
UNION ALL SELECT 'machine with no bud that can use it', count(*) FROM machine m WHERE NOT EXISTS (SELECT 1 FROM bud_machine g WHERE g.machine_id = m.machine_id)
UNION ALL SELECT 'grant whose owner differs from its bud or machine', count(*) FROM bud_machine g JOIN bud b ON b.bud_id = g.bud_id JOIN machine m ON m.machine_id = g.machine_id
  WHERE b.created_by_user_id <> g.created_by_user_id OR m.created_by_user_id <> g.created_by_user_id
-- Machine-meaning columns must point at a machine.
UNION ALL SELECT 'terminal_session with an unknown machine', count(*) FROM terminal_session x WHERE NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = x.machine_id)
UNION ALL SELECT 'terminal_command with a bud id as its machine', count(*) FROM terminal_command x JOIN bud b ON b.bud_id = x.machine_id
UNION ALL SELECT 'proxied_site with an unknown machine', count(*) FROM proxied_site x WHERE NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = x.machine_id)
UNION ALL SELECT 'file_session with an unknown machine', count(*) FROM file_session x WHERE NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = x.machine_id)
UNION ALL SELECT 'browser_resource with an unknown machine', count(*) FROM browser_resource x WHERE NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = x.machine_id)
UNION ALL SELECT 'browser_session with an unknown machine', count(*) FROM browser_session x WHERE NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = x.machine_id)
UNION ALL SELECT 'data_access_request with an unknown machine', count(*) FROM data_access_request x WHERE NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = x.machine_id)
-- Thread-identity columns must agree with the thread.
UNION ALL SELECT 'agent_invocation whose bud differs from its thread', count(*) FROM agent_invocation x JOIN thread t ON t.thread_id = x.thread_id WHERE t.bud_id <> x.bud_id
UNION ALL SELECT 'browser_session whose bud differs from its thread', count(*) FROM browser_session x JOIN thread t ON t.thread_id = x.thread_id WHERE t.bud_id <> x.bud_id
UNION ALL SELECT 'automation_proposal whose bud differs from its thread', count(*) FROM automation_proposal x JOIN thread t ON t.thread_id = x.thread_id WHERE t.bud_id <> x.bud_id
-- Automations: every stored target resolves to a Bud the rule's owner holds.
-- A rule that was already unresolvable before the migration shows up here too.
UNION ALL SELECT 'automation draft whose target bud does not resolve', count(*) FROM automation a WHERE a.state <> 'deleted'
  AND NOT EXISTS (SELECT 1 FROM bud b WHERE b.bud_id = a.draft->>'bud_id' AND b.created_by_user_id = a.created_by_user_id)
UNION ALL SELECT 'automation revision whose target bud does not resolve', count(*) FROM automation_revision r JOIN automation a ON a.id = r.automation_id AND a.state <> 'deleted'
  WHERE NOT EXISTS (SELECT 1 FROM bud b WHERE b.bud_id = r.definition->>'bud_id' AND b.created_by_user_id = r.created_by_user_id)
UNION ALL SELECT 'pending automation proposal that no longer equals its rule''s draft', count(*) FROM automation_proposal p JOIN automation a ON a.id = p.automation_id
  WHERE p.status = 'pending' AND a.version = p.draft_version AND a.draft <> p.definition
UNION ALL SELECT 'bootstrap proposal left pending', count(*) FROM automation_bootstrap_proposal WHERE status = 'pending'
-- Renamed values.
UNION ALL SELECT 'stored model id with the old bud-local prefix', (SELECT count(*) FROM thread WHERE model_id LIKE 'bud-local:%')
  + (SELECT count(*) FROM agent_invocation WHERE model LIKE 'bud-local:%') + (SELECT count(*) FROM llm_call WHERE model LIKE 'bud-local:%')
  + (SELECT count(*) FROM automation WHERE draft->>'model' LIKE 'bud-local:%') + (SELECT count(*) FROM automation_revision WHERE definition->>'model' LIKE 'bud-local:%')
  + (SELECT count(*) FROM automation_proposal WHERE definition->>'model' LIKE 'bud-local:%')
UNION ALL SELECT 'machine-local model id naming an unknown machine', count(*) FROM thread t
  WHERE t.model_id LIKE 'machine-local:%' AND NOT EXISTS (SELECT 1 FROM machine m WHERE m.machine_id = split_part(t.model_id, ':', 2))
UNION ALL SELECT 'invocation still waiting_for_bud', count(*) FROM agent_invocation WHERE status = 'waiting_for_bud'
UNION ALL SELECT 'message path_context still stamped with bud_id', count(*) FROM message WHERE metadata->'path_context' ? 'bud_id';

-- Row counts. Take the same counts before migrating (`bud` then is `machine`
-- now; unowned devices are deleted by the migration, so compare owned rows).
SELECT 'machine' AS table, count(*) AS rows FROM machine
UNION ALL SELECT 'bud', count(*) FROM bud
UNION ALL SELECT 'bud_machine', count(*) FROM bud_machine
UNION ALL SELECT 'thread', count(*) FROM thread
UNION ALL SELECT 'message', count(*) FROM message
UNION ALL SELECT 'agent_invocation', count(*) FROM agent_invocation
UNION ALL SELECT 'terminal_session', count(*) FROM terminal_session
UNION ALL SELECT 'automation', count(*) FROM automation
UNION ALL SELECT 'automation_proposal', count(*) FROM automation_proposal
UNION ALL SELECT 'browser_session', count(*) FROM browser_session
UNION ALL SELECT 'proxied_site', count(*) FROM proxied_site;
