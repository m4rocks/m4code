# Test ledger: Rust host to TypeScript host

One row for every `#[test]` / `#[tokio::test]` in `src-tauri/src`. A row says `contract:` only where a black-box test
in `tests/contract` would fail if that rule broke. Everything else needs a unit test once the TypeScript module exists.

| Total | contract | unit: needed (PENDING + MISSING) |
| --- | --- | --- |
| 493 | 103 | 74 |

## Running the suite

```
vp test run --config tests/contract/vitest.config.ts                    # contract suite and fake-agent parity
vp test run --config tests/contract/vitest.config.ts tests/contract     # contract suite only
```

- `M4CODE_HOST_BIN`: the host under test, a program or a JSON array such as `["node","host/main.ts"]`. Default:
  `D:\m4code-ref\bin\m4code.exe`.
- `M4CODE_FAKE_AGENT=ts` runs the hosts against `tests/fake-agent/fake-agent.ts` instead of the Rust binary
  (`M4CODE_FAKE_AGENT_BIN`).

## Where the reference differs from CONTRACT.md

The tests assert what the reference does.

| Subject | CONTRACT.md | Reference |
| --- | --- | --- |
| `threads.continueFresh`, `platform.checks`, `platform.enableTailscaleHttps` | no row | routed, with scopes `write`, `read`, `orchestrate` |
| `message.send` result | `{ queued }` | `{ queued, outcome }`, outcome `sent`, `queued`, `steered` or `restarted` |
| `ping` | not listed | answers `"pong"` |
| `usage.windows` params | `{}` | also `{ force: true }` |
| `POST /attachments` auth | "as above" | header or cookie only, `?token=` is not read (downloads do read it) |
| `notify` events | not described | no socket gets one (other than `info`) while any socket reports a visible window |
| `resync` notification | not described | sent to a socket that fell behind (read from source, not exercised) |

## Reference behavior a port could easily miss

- An ACP error with code `-32000` means "sign in": the fake agent's `limit` keyword leaves a session `failed`
  ("Authentication required: …"), not `limited`.
- `limitResetsAt` comes from the stored usage windows; the row published as the turn fails may not carry it yet.
- On Windows the home folder ignores `USERPROFILE`, and is absent when its `AppData` folders are. Test hosts run
  without them, so they cannot write into the real user's home; `home: true` is used only for reads and one uninstall
  whose skill name nothing else can have.
- Messages differ between similar refusals: an unknown session is "No such thread.", "No such session." or
  "That session does not exist."; `terminal.open` says "That folder is outside…", `files.*` "That path is outside…".
- `worktrees.stored` answers `mainCheckout` with `/` separators on Windows, other folders with `\`.
- Any connected client's `host.visibility` suppresses notices; `settings.set` accepts an unknown key and drops it.

## Needs live proof

Only the refusal or offline path is tested, because the rest needs the network, `gh`, Tailscale, a real agent account
or would change the machine:

- `github.repo`, `items`, `detail`, `choices`, `change`, `createIssue`, `checkout`; `git.createPr` success.
- `skills.catalog`, `install`, `installRepo`, `update` success; `skills.toggle` success (it links into harness folders).
- `harness.install` success and Antigravity's refusal; `signIn`, `signOut`, `checkUpdate` for CLIs other than a stand-in
  `claude`; the latest version in `checkUpdate`.
- `platform.reveal`, `openEditor` success; `platform.enableTailscaleHttps`; the tailnet listener, `tailscale serve`,
  peers over Tailscale, and a proxied request with remote access on; `--allow-bind`.
- `usage.windows` reading a real account; Web Push beyond the outgoing connection; titles, commit messages and maps
  from a real model; `rust-analyzer`, `gopls`, `pyright`, `clangd`; the wake lock and `start_on_login`.

## Ledger

| File | Rust test | Rule | Status |
| --- | --- | --- | --- |
| autostart.rs | `exec_paths_are_quoted_and_ones_with_specials_refused` | exec paths are quoted and ones with specials refused | unit: host/autostart.test.ts:10: quotes the program path and refuses special characters |
| datadir.rs | `a_second_app_cannot_take_a_data_folder_until_the_first_lets_go` | a second app cannot take a data folder until the first lets go | contract: auth: a second host on the same data folder names the first and exits 1 |
| datadir.rs | `session_ids_cannot_escape_the_directory` | session ids cannot escape the directory | unit: host/datadir.test.ts:162: cannot be named out of their folder by an id |
| datadir.rs | `default_data_dir_matches_persisted_layout` | default data dir matches persisted layout | unit: host/datadir.test.ts:168: keep the layout existing users have |
| files.rs | `lists_folders_first_without_ignored_files_or_git` | lists folders first without ignored files or git | unit: host/files.test.ts:16: lists folders first without ignored files or .git |
| files.rs | `rank_paths_prefers_filename_and_contiguous_matches` | rank paths prefers filename and contiguous matches | unit: host/files.test.ts:62: prefers filename and contiguous matches |
| git/commit.rs | `branch_name_rules_match_git_and_reject_options` | branch name rules match git and reject options | contract: git: bad branch names are refused before git runs; git: git.switch moves to a branch, or makes one |
| git/mod.rs | `a_worktree_inside_the_main_checkout_is_told_apart_from_it` | a worktree inside the main checkout is told apart from it | unit: host/git/info.test.ts:17: tells a worktree inside the main checkout apart from it |
| git/mod.rs | `not_a_repo` | a folder outside git is not detected as a repository | contract: worktrees: refusals: no repository, outside the host |
| git/snapshot.rs | `a_patch_keeps_carriage_returns_and_reads_paths_that_look_like_two` | a patch keeps carriage returns and reads paths that look like two | unit: host/git/snapshot.test.ts:10: keeps carriage returns and reads paths that look like two |
| git/snapshot.rs | `snapshot_and_restore_leave_user_index_alone_and_revert_files` | snapshot and restore leave user index alone and revert files | unit: host/git/snapshot.test.ts:29: leaves the user's index alone and reverts files |
| git/worktree.rs | `deleting_a_folder_named_through_its_parent_is_refused` | deleting a folder named through its parent is refused | contract: worktrees: worktrees.deleteUnlisted deletes only a folder of the store |
| git/worktree.rs | `a_failed_listing_never_authorizes_deleting_a_worktree` | a failed listing never authorizes deleting a worktree | unit: host/git/worktree.test.ts:37: never deletes files after a failed listing |
| git/worktree.rs | `only_m4codes_worktree_folders_are_in_store` | only m4codes worktree folders are in store | unit: host/git/worktree.test.ts:51: counts only m4code's worktree folders as in its store |
| git/worktree.rs | `a_worktree_is_merged_only_with_no_changed_files_and_its_commits_on_main_or_its_pull_request_merged` | a worktree is merged only with no changed files and its commits on main or its pull request merged | unit: host/git/worktree.test.ts:69: merges only with no changed files and its commits on main or its pull request merged |
| git/worktree.rs | `unmerged_commits_keep_the_branch_and_changed_files_need_discard` | unmerged commits keep the branch and changed files need discard | unit: host/git/worktree.test.ts:94: keeps the branch of unmerged commits and needs discard for changed files |
| git/worktree.rs | `main_checkout_and_unlisted_folders_are_never_removed_and_external_worktrees_keep_their_branch` | main checkout and unlisted folders are never removed and external worktrees keep their branch | unit: host/git/worktree.test.ts:107: never removes the main checkout or unlisted folders, and keeps an external worktree |
| git/worktree.rs | `only_folders_in_the_data_folder_are_deleted_when_git_does_not_list_them` | only folders in the data folder are deleted when git does not list them | contract: worktrees: worktrees.deleteUnlisted deletes only a folder of the store |
| git/worktree.rs | `someone_elses_lock_stays_and_git_refuses` | someone elses lock stays and git refuses | unit: host/git/worktree.test.ts:129: leaves someone else's lock for git to refuse |
| github/change.rs | `closing_says_why_and_reopening_undoes_it` | closing says why and reopening undoes it | unit: host/github/change.test.ts:18: says why when closing, and reopening undoes it |
| github/change.rs | `a_merge_and_a_review_name_the_commit_that_was_seen` | a merge and a review name the commit that was seen | unit: host/github/change.test.ts:26: names the commit that was seen in a merge and a review |
| github/change.rs | `a_line_comment_lands_on_the_side_it_was_made_on` | a line comment lands on the side it was made on | unit: host/github/change.test.ts:39: lands a line comment on the side it was made on |
| github/change.rs | `reviewers_are_only_asked_or_let_go_when_there_are_any` | reviewers are only asked or let go when there are any | unit: host/github/change.test.ts:47: asks or lets go reviewers only when there are any |
| github/change.rs | `leaving_a_milestone_sends_null` | leaving a milestone sends null | unit: host/github/change.test.ts:55: sends null to leave a milestone and names a mutation |
| github/change.rs | `a_mutation_names_its_input_type` | a mutation names its input type | unit: host/github/change.test.ts:55: sends null to leave a milestone and names a mutation |
| github/change.rs | `a_branch_is_deleted_once_and_never_the_default_one` | a branch is deleted once and never the default one | unit: host/github/change.test.ts:60: deletes a branch once and never the default one |
| github/change.rs | `only_failed_runs_start_again` | only failed runs start again | unit: host/github/change.test.ts:79: starts only failed runs again |
| github/cli.rs | `graphql_errors_and_classification` | GraphQL errors surface; gh failures classified | unit: host/github/cli.test.ts:42: joins GraphQL errors and classifies failures |
| github/model.rs | `status_reads_title_and_whether_it_is_open_closed_or_merged` | status reads title and whether it is open closed or merged | unit: host/github/model.test.ts:6: reads title and whether it is open, closed or merged |
| github/model.rs | `the_state_is_replaced_in_place` | the state is replaced in place | unit: host/github/model.test.ts:20: replaces the state in place |
| github/model.rs | `search_is_scoped_and_sorted` | search is scoped and sorted | unit: host/github/model.test.ts:27: scopes and sorts a search |
| github/model.rs | `diff_lines_are_numbered` | diff lines are numbered | unit: host/github/model.test.ts:32: numbers diff lines |
| github/model.rs | `list_page_parses_issues_and_pulls` | list page parses issues and pulls | unit: host/github/model.test.ts:41: parses a list page of issues and pulls |
| github/model.rs | `timeline_skips_unknown_events` | timeline skips unknown events | unit: host/github/model.test.ts:70: skips unknown timeline events |
| github/model.rs | `a_thread_hangs_on_the_comment_that_started_it` | a thread hangs on the comment that started it | unit: host/github/model.test.ts:88: hangs a thread on the comment that started it |
| harness/acp.rs | `a_line_that_is_not_text_does_not_end_the_connection` | a line that is not text does not end the connection | unit: host/harness/acp/connection.test.ts:45: skips lines that are not the protocol, whatever their encoding |
| harness/acp.rs | `broken_stdin_resolves_requests_even_while_stdout_is_open` | broken stdin resolves requests even while stdout is open | unit: host/harness/acp/connection.test.ts:126: answers everyone waiting when the agent's input breaks, even while its output is open |
| harness/acp.rs | `rpc_errors_keep_authentication_codes_and_data` | rpc errors keep authentication codes and data | unit: host/harness/acp/connection.test.ts:107: keeps an error's code and data, and says when it is about signing in |
| harness/acp.rs | `internal_errors_reach_the_caller_with_codex_detail` | internal errors reach the caller with codex detail | unit: host/harness/acp/connection.test.ts:115: shows the detail behind a generic internal error |
| harness/acp.rs | `a_turn_streams_asks_permission_and_ends` | a turn streams asks permission and ends | contract: demo: an approved permission request writes the file |
| harness/acp.rs | `elicitation_parses_choices_and_required_vs_optional_text` | elicitation parses choices and required vs optional text | unit: host/harness/acp/elicitation.test.ts:8: asks choices, and lets optional text be skipped |
| harness/acp.rs | `initialize_params_advertise_subagents_and_merge_client_meta` | initialize params advertise subagents and merge client meta | unit: host/harness/acp/connection.test.ts:193: offers an adapter's extensions beside its own |
| harness/antigravity/limits.rs | `parses_pools_rejects_bad_readings_and_checks_cli_gates` | parses pools rejects bad readings and checks cli gates | unit: host/harness/antigravity/antigravity.test.ts:219: are read per group, rejecting bad readings; host/harness/antigravity/antigravity.test.ts:229: are asked for only of an agy that answers without a model |
| harness/antigravity/mod.rs | `instructions_go_into_the_system_prompt_only_when_agy_offers_it` | instructions go into the system prompt only when agy offers it | unit: host/harness/antigravity/antigravity.test.ts:180: goes instructions into the system prompt only when it offers that |
| harness/antigravity/mod.rs | `text_generation_uses_an_isolated_hook_that_denies_tools` | text generation uses an isolated hook that denies tools | unit: host/harness/antigravity/antigravity.test.ts:148: denies every tool during text generation |
| harness/antigravity/mod.rs | `extracts_conversation_id_from_invoke_subagent_launch_output` | extracts conversation id from invoke subagent launch output | unit: host/harness/antigravity/antigravity.test.ts:200: names the conversation a subagent launch started |
| harness/antigravity/mod.rs | `prompt_steering_requires_agy_1_5_or_newer` | prompt steering requires agy 1 5 or newer | unit: host/harness/antigravity/antigravity.test.ts:194: takes a steer as a prompt from 1.5 |
| harness/antigravity/read_only.rs | `m4codes_own_reading_tools_are_allowed_and_its_others_are_not` | m4codes own reading tools are allowed and its others are not | unit: host/harness/antigravity/antigravity.test.ts:73: allows m4code |
| harness/antigravity/read_only.rs | `only_reading_tools_are_allowed` | only reading tools are allowed | unit: host/harness/antigravity/antigravity.test.ts:65: allows only reading tools |
| harness/antigravity/read_only.rs | `the_script_denies_when_m4code_is_missing` | the script denies when m4code is missing | unit: host/harness/antigravity/antigravity.test.ts:105: denies when the check cannot start |
| harness/capabilities.rs | `every_adapter_table_has_valid_sources_and_tests` | every adapter table has valid sources and tests | unit: host/harness/registry.test.ts:25: each state where every capability comes from |
| harness/capabilities.rs | `a_cross_harness_subagent_needs_the_toggle_on_both_sides` | a cross harness subagent needs the toggle on both sides | unit: host/harness/registry.test.ts:35: need the cross-harness toggle on both sides for a subagent |
| harness/claude/costly.rs | `a_clean_setup_has_no_findings` | a clean setup has no findings | unit: host/harness/claude/claude.test.ts:233: are not found in a clean setup |
| harness/claude/costly.rs | `caching_off_is_found_in_the_environment_and_says_where` | caching off is found in the environment and says where | unit: host/harness/claude/claude.test.ts:237: say where they were set |
| harness/claude/costly.rs | `the_settings_file_env_block_is_read_too` | the settings file env block is read too | unit: host/harness/claude/claude.test.ts:237: say where they were set |
| harness/claude/costly.rs | `a_variable_set_to_off_is_not_a_finding` | a variable set to off is not a finding | unit: host/harness/claude/claude.test.ts:245: do not count a variable set to off, and take the environment over the file |
| harness/claude/costly.rs | `the_process_environment_wins_over_the_file` | the process environment wins over the file | unit: host/harness/claude/claude.test.ts:245: do not count a variable set to off, and take the environment over the file |
| harness/claude/costly.rs | `a_missing_or_broken_settings_file_gives_an_empty_env_block` | a missing or broken settings file gives an empty env block | unit: host/harness/claude/claude.test.ts:251: read an empty env block from a missing or broken file |
| harness/claude/helper.rs | `two_builds_with_different_helpers_use_different_folders` | two builds with different helpers use different folders | unit: host/platform/bundled-script.test.ts:13: goes into a folder named after its content |
| harness/claude/helper.rs | `identical_helper_is_not_rewritten` | identical helper is not rewritten | unit: host/platform/bundled-script.test.ts:22: is not rewritten when it is there already, and is mended when it is not |
| harness/claude/mod.rs | `the_last_worktree_state_line_decides` | the last worktree state line decides | unit: host/harness/claude/claude.test.ts:47: says by its last worktree line where the session is |
| harness/claude/mod.rs | `entrypoint_defaults_to_m4code_and_honors_settings_json` | entrypoint defaults to m4code and honors settings json | unit: host/harness/claude/claude.test.ts:89: says m4code is calling unless settings.json says otherwise |
| harness/claude/mod.rs | `claude_never_compacts_idle_sessions_on_its_own` | claude never compacts idle sessions on its own | MISSING |
| harness/claude/mod.rs | `disabled_credits_override_both_claude_attribution_defaults` | disabled credits override both claude attribution defaults | MISSING |
| harness/claude/mod.rs | `probe_env_sets_entrypoint` | probe env sets entrypoint | unit: host/harness/claude/claude.test.ts:89: says m4code is calling unless settings.json says otherwise |
| harness/claude/mod.rs | `editable_claude_subagent_inherits_parent_permission_and_read_only_stays_locked` | editable claude subagent inherits parent permission and read only stays locked | unit: host/harness/claude/claude.test.ts:142: lets an editing subagent inherit the permission, and locks a read-only one |
| harness/claude/trim.rs | `a_session_goes_without_the_fluff_and_keeps_what_the_model_expects` | a session goes without the fluff and keeps what the model expects | unit: host/harness/claude/claude.test.ts:264: is the fluff, keeping what the model expects |
| harness/claude/trim.rs | `turning_trims_and_skills_off_takes_out_only_what_m4code_added` | turning trims and skills off takes out only what m4code added | MISSING partial: claude.test.ts:264 checks the fluff and skills lists, not turning them off |
| harness/claude/trim.rs | `the_skills_field_validates_and_deduplicates_names` | the skills field validates and deduplicates names | unit: host/harness/claude/claude.test.ts:275: validates and deduplicates the skills field |
| harness/claude/usage.rs | `reads_the_live_usage_answer` | reads the live usage answer | unit: host/harness/claude/claude.test.ts:185: is read as shares of each window |
| harness/codex/limits.rs | `reads_windows_and_ignores_null_or_other_buckets` | reads windows and ignores null or other buckets | unit: host/harness/codex/codex.test.ts:178: give the newest windows, ignoring null or other buckets |
| harness/codex/limits.rs | `parses_app_server_rate_limits_response` | parses app server rate limits response | unit: host/harness/codex/codex.test.ts:211: is read by window length, from the plan's bucket |
| harness/codex/mod.rs | `an_mcp_call_and_a_spawned_subagent_read_as_what_they_are` | an mcp call and a spawned subagent read as what they are | unit: host/harness/codex/codex.test.ts:30: reads an MCP call and a spawned subagent as what they are |
| harness/compaction.rs | `shortest_reported_cache_write_wins` | shortest reported cache write wins | unit: host/harness/compaction.test.ts:6: lasts as long as the shortest reported write |
| harness/defaults.rs | `saved_defaults_load_into_the_shared_modes` | saved defaults load into the shared modes | unit: host/harness/registry.test.ts:62: name their modes as an old saved default is read |
| harness/defaults.rs | `effort_names_match_what_is_saved` | effort names match what is saved | MISSING |
| harness/limits.rs | `rfc3339` | usage-log timestamps parse as RFC 3339 | unit: host/harness/limits/rfc3339.test.ts:6: is unix seconds |
| harness/limits.rs | `runway_tracker_estimates_remaining_tokens_and_nudges_once_per_window` | runway tracker estimates remaining tokens and nudges once per window | unit: host/harness/limits/limits.test.ts:127: estimates what is left and says it once per window |
| harness/limits.rs | `runway_tracker_ignores_resets_at_jitter_within_same_window` | runway tracker ignores resets at jitter within same window | unit: host/harness/limits/limits.test.ts:139: does not take a wobbling or missing reset time for a new window |
| harness/limits.rs | `detects_common_usage_limit_error_messages` | detects common usage limit error messages | MISSING |
| harness/limits.rs | `pace_tracker_notifies_early_escalates_once_and_rearms_on_reset` | pace tracker notifies early escalates once and rearms on reset | unit: host/harness/limits/limits.test.ts:86: warns early, escalates once, and starts over with a new window |
| harness/mod.rs | `an_agent_override_keeps_a_path_with_spaces_and_still_takes_arguments` | an agent override keeps a path with spaces and still takes arguments | unit: host/harness/registry.test.ts:109: keeps a path with spaces and still takes arguments |
| harness/mod.rs | `absent_subagent_permissions_default_on_and_explicit_choices_survive` | absent subagent permissions default on and explicit choices survive | unit: host/harness/registry.test.ts:99: give absent subagent permissions as on and keep explicit choices |
| harness/mod.rs | `an_mcp_server_lists_its_environment_by_name` | an mcp server lists its environment by name | unit: host/harness/registry.test.ts:120: is given an MCP server's environment by name |
| harness/mod.rs | `the_store_names_harnesses_in_lowercase` | the store names harnesses in lowercase | MISSING |
| harness/opencode.rs | `compaction_overrides_preserve_user_config_and_child_permissions` | compaction overrides preserve user config and child permissions | unit: host/harness/opencode/opencode.test.ts:32: overrides compaction and keeps the user |
| harness/opencode.rs | `a_childs_run_and_steps_route_to_its_projected_child_thread` | a childs run and steps route to its projected child thread | unit: host/harness/opencode/opencode.test.ts:94: routes its status and steps to its projected child thread |
| harness/permission.rs | `harness_permission_mappings_and_fallbacks_stay_consistent` | harness permission mappings and fallbacks stay consistent | unit: host/harness/registry.test.ts:46: keep permission mappings and fallbacks consistent |
| harness/runner/tests.rs | `codex_usage_limits_keep_their_words` | codex usage limits keep their words | MISSING |
| harness/runner/tests.rs | `permission_requests_are_answered_with_the_narrowest_fitting_option` | permission requests are answered with the narrowest fitting option | MISSING partial: acp connection.test.ts:81 answers a permission but does not test the narrowest option choice |
| harness/runner/tests.rs | `model_listing_cleans_up_opencode_and_avoids_persisting_claude` | model listing cleans up opencode and avoids persisting claude | unit: host/harness/probe.test.ts:32: cleans up the session OpenCode would keep; host/harness/probe.test.ts:44: keeps Claude from saving it at all |
| harness/runner/tests.rs | `catalog_reads_efforts_for_each_model` | catalog reads efforts for each model | unit: host/harness/probe.test.ts:55: reads the efforts of each model |
| harness/runner/tests.rs | `listing_vibe_models_does_not_change_the_saved_model` | listing vibe models does not change the saved model | unit: host/harness/probe.test.ts:62: does not change Vibe |
| harness/subagents.rs | `missing_subagent_settings_enable_edits_and_cross_harness_work` | missing subagent settings enable edits and cross harness work | unit: host/store/settings.test.ts:45: enable edits and cross-harness work when nothing is saved for an agent |
| harness/subagents.rs | `legacy_delegation_switches_merge_and_round_trip` | legacy delegation switches merge and round trip | unit: host/store/settings.test.ts:35: merge Claude's delegation switches in both directions |
| harness/text_generation.rs | `generation_returns_reply_refuses_tools_and_parses_claude_print` | generation returns reply refuses tools and parses claude print | unit: host/harness/text-generation.test.ts:44: returns the reply, after picking the model; host/harness/text-generation.test.ts:58: refuses tools, permission requests and questions |
| harness/thread.rs | `a_harness_start_is_left_out_of_the_transcript` | a harness start is left out of the transcript | unit: host/harness/thread/thread.test.ts:319: leaves a harness start, thoughts and notices out of the transcript |
| harness/thread.rs | `replay_settles_only_unfinished_operations` | replay settles only unfinished operations | unit: host/harness/thread/thread.test.ts:264: settles only operations that never finished |
| harness/thread.rs | `delayed_steer_echoes_do_not_merge_into_the_last_user_message` | delayed steer echoes do not merge into the last user message | unit: host/harness/thread/thread.test.ts:65: does not merge delayed echoes into the last user message |
| harness/thread.rs | `a_steered_message_is_not_doubled_by_its_echo` | a steered message is not doubled by its echo | contract: messages: steered into the running turn |
| harness/thread.rs | `tool_index_follows_append_truncation_and_replaced_history` | tool index follows append truncation and replaced history | unit: host/harness/thread/thread.test.ts:175: follows calls through appended, replaced and cut history |
| harness/thread.rs | `a_hand_off_shows_only_the_message_the_user_typed_and_trims_long_transcripts` | a hand off shows only the message the user typed and trims long transcripts | unit: host/harness/thread/thread.test.ts:96: shows only what the user typed of a hand-off, and trims a long transcript |
| harness/thread.rs | `a_message_steered_in_while_the_agent_writes_goes_under_the_whole_message` | a message steered in while the agent writes goes under the whole message | unit: host/harness/thread/thread.test.ts:36: puts a message steered in while the agent writes under the whole message |
| harness/thread.rs | `shell_deltas_accumulate_and_final_output_replaces_the_snapshot` | shell deltas accumulate and final output replaces the snapshot | unit: host/harness/thread/thread.test.ts:143: collects shell output until the final output replaces it |
| harness/thread.rs | `acp_terminal_output_stays_live_until_exit_and_maps_exit_status` | acp terminal output stays live until exit and maps exit status | unit: host/harness/thread/thread.test.ts:161: keeps a terminal live until it exits, and maps how it exited |
| harness/thread.rs | `cache_usage_parses_acp_and_anthropic_shapes` | cache usage parses acp and anthropic shapes | unit: host/harness/thread/thread.test.ts:306: reads usage in ACP's and Anthropic's shapes, and adds it up |
| harness/thread.rs | `m4code_mcp_titles_from_every_harness_set_server_and_capture_json` | m4code mcp titles from every harness set server and capture json | unit: host/harness/thread/thread.test.ts:238: names another server by its own name, and a file named like m4code by none |
| harness/vibe.rs | `installed_server_capabilities` | Vibe's capabilities follow the installed server | MISSING |
| harness/vibe.rs | `native_subagent_updates` | Vibe's subagent updates are projected | unit: host/harness/vibe/vibe.test.ts:18: names its native subagents |
| harness/vibe.rs | `compact_start_keeps_the_call_id` | compact start keeps the call id | unit: host/harness/vibe/vibe.test.ts:37: keeps a compaction call's id, and leaves out the manual command's checkpoint |
| harness/vibe.rs | `approval_policies` | Vibe permission maps to its approval policy | unit: host/harness/vibe/vibe.test.ts:46: has two approval policies and no read-only mode |
| harness/vibe.rs | `a_read_only_child_is_refused` | a read only child is refused | unit: host/harness/vibe/vibe.test.ts:53: refuses a read-only child, and text generation |
| harness/vibe.rs | `stdio_tools` | Vibe gets its MCP tools over stdio | unit: host/harness/vibe/vibe.test.ts:63: takes m4code's tools over stdio |
| harness/vibe.rs | `session_options_and_updates` | Vibe session options and updates map | unit: host/harness/vibe/vibe.test.ts:69: reports its options and updates in ACP's own words |
| host/attached.rs | `close_needs_open_then_closed_and_a_fresh_check_after_cleanup` | close needs open then closed and a fresh check after cleanup | unit: host/github/attached.test.ts:18: close needs open then closed and a fresh check after cleanup |
| host/attached.rs | `automatic_close_waits_until_viewers_leave_the_session` | automatic close waits until viewers leave the session | unit: host/github/attached.test.ts:300: automatic close waits until every viewer leaves; closed while viewed retries after leaving |
| host/attached.rs | `an_open_item_closed_while_viewed_retries_when_the_viewer_leaves` | an open item closed while viewed retries when the viewer leaves | unit: host/github/attached.test.ts:300: automatic close waits until every viewer leaves; closed while viewed retries after leaving |
| host/attached.rs | `drains_mcp_link_and_unlink_files_symmetrically` | drains mcp link and unlink files symmetrically | unit: host/github/attached.test.ts:320: drains MCP link and unlink files symmetrically |
| host/attached/activity.rs | `follows_the_explicit_target_and_not_the_comment_or_a_search_result` | follows the explicit target and not the comment or a search result | unit: host/github/activity.test.ts:6: follows explicit target and not comment or search result |
| host/attached/activity.rs | `only_direct_github_calls_supply_targets` | only direct github calls supply targets | unit: host/github/activity.test.ts:48: only direct github calls supply targets |
| host/auth.rs | `the_bootstrap_token_has_every_scope` | the bootstrap token has every scope | contract: terminals: a shell in the folder, whose output reaches the socket that opened it and no other; auth: devices.pair answers a six-digit code, its expiry five minutes off, and where to go |
| host/auth.rs | `a_code_pairs_once_and_wrong_codes_run_out` | a code pairs once and wrong codes run out | contract: auth: a code redeems once, for a token, the host's names, its address and a cookie; auth: five wrong guesses close pairing, counting down, for every open code at once |
| host/auth.rs | `a_second_code_leaves_the_first_open_and_shares_its_attempts` | a second code leaves the first open and shares its attempts | contract: auth: five wrong guesses close pairing, counting down, for every open code at once |
| host/auth.rs | `pairing_again_with_the_old_token_revokes_the_old_device` | pairing again with the old token revokes the old device | contract: auth: pairing again with the old token in ${how} leaves one device |
| host/auth.rs | `peer_invites_never_evict_a_manual_pairing_code` | peer invites never evict a manual pairing code | contract: auth: codes for peers never push out a code the user is reading, and stop at four |
| host/auth.rs | `open_codes_never_exceed_the_cap` | open codes never exceed the cap | contract: auth: several codes stay open at once, at most four, the oldest going first; auth: codes for peers never push out a code the user is reading, and stop at four |
| host/bridge.rs | `starting_a_session_needs_a_folder_m4code_may_use` | starting a session needs a folder m4code may use | PENDING |
| host/bridge.rs | `a_handoff_waits_until_the_turn_that_asked_for_it_ends` | a handoff waits until the turn that asked for it ends | PENDING |
| host/bridge.rs | `search_finds_sessions_by_transcript_content_and_filters` | search finds sessions by transcript content and filters | PENDING |
| host/bridge.rs | `send_message_close_and_set_model_on_another_session` | send message close and set model on another session | PENDING |
| host/bridge.rs | `a_session_is_found_on_a_computer_that_shares_this_ones_name` | a session is found on a computer that shares this ones name | PENDING |
| host/bridge.rs | `peer_bridge_forwards_reads_messages_and_moves_sessions_across_devices` | peer bridge forwards reads messages and moves sessions across devices | PENDING |
| host/bridge.rs | `list_models_includes_fresh_usage_and_pace_when_present` | list models includes fresh usage and pace when present | PENDING |
| host/bridge.rs | `list_models_shows_the_efforts_each_model_supports` | list models shows the efforts each model supports | PENDING |
| host/check.rs | `a_link_ended_by_an_escape_does_not_swallow_the_rest` | a link ended by an escape does not swallow the rest | unit: host/checks/distill.test.ts:5: a link ended by an escape does not swallow the rest; colors and CR are removed |
| host/check.rs | `a_timed_out_command_takes_what_it_started_with_it` | a timed out command takes what it started with it | unit: host/checks/checks.test.ts:92: timeout ends the process tree and keeps preceding output; raw captures are bounded |
| host/check.rs | `strip_ansi_removes_color_codes` | strip ansi removes color codes | unit: host/checks/distill.test.ts:5: a link ended by an escape does not swallow the rest; colors and CR are removed |
| host/check.rs | `cargo_parser_keeps_only_failures_and_deduplicates_errors` | cargo parser keeps only failures and deduplicates errors | unit: host/checks/distill.test.ts:10: cargo parser keeps only failures and deduplicates errors |
| host/check.rs | `output_survives_a_helper_that_outlives_the_command` | output survives a helper that outlives the command | MISSING |
| host/check.rs | `tsc_vitest_pytest_and_go_parsers_distill_cleanly` | tsc vitest pytest and go parsers distill cleanly | unit: host/checks/distill.test.ts:21: tsc vitest pytest and go parsers distill cleanly |
| host/check.rs | `read_only_session_cannot_run_check` | read only session cannot run check | unit: host/checks/checks.test.ts:16: read only cannot run; full access runs and saves log |
| host/check.rs | `full_access_session_runs_check_and_saves_log` | full access session runs check and saves log | unit: host/checks/checks.test.ts:16: read only cannot run; full access runs and saves log |
| host/check.rs | `a_check_cancelled_before_it_begins_starts_nothing` | a check cancelled before it begins starts nothing | unit: host/checks/checks.test.ts:64: a check cancelled before it begins starts nothing and ownership limits cancellation |
| host/check.rs | `a_cancelled_check_takes_what_its_command_started_with_it` | a cancelled check takes what its command started with it | unit: host/checks/checks.test.ts:31: cancelling a running check kills its child and grandchild |
| host/check.rs | `consecutive_check_failures_tip_advisor_and_reset_on_pass` | consecutive check failures tip advisor and reset on pass | unit: host/checks/checks.test.ts:77: consecutive failures tip advisor and reset on pass |
| host/fresh.rs | `the_fallback_reads_prompts_tools_and_the_last_reply` | the fallback reads prompts tools and the last reply | MISSING |
| host/intelligence.rs | `suggestions_start_on` | suggestions start on | contract: settings: intelligence.nudge is null without a reason, and names another agent when this one is nearly spent |
| host/intelligence.rs | `an_effort_the_model_lacks_moves_to_the_closest_it_has` | an effort the model lacks moves to the closest it has | unit: host/insight/insight.test.ts:36: the model lacks moves to the closest it has |
| host/intelligence.rs | `worker_efforts_follow_the_worker_kind` | worker efforts follow the worker kind | unit: host/insight/insight.test.ts:43: of a worker is the lowest for quick work, else the usual one, and never max |
| host/intelligence.rs | `closed_codex_sessions_use_the_known_thirty_minute_lifetime` | closed codex sessions use the known thirty minute lifetime | MISSING |
| host/intelligence.rs | `a_closed_session_goes_cold_by_its_last_turn_and_the_known_lifetime` | a closed session goes cold by its last turn and the known lifetime | MISSING |
| host/intelligence.rs | `suggestions_label_different_limiting_windows` | suggestions label different limiting windows | unit: host/insight/insight.test.ts:73: names the window that is tight for each agent |
| host/intelligence.rs | `suggestions_need_a_clear_reason_and_another_agent_with_room` | suggestions need a clear reason and another agent with room | unit: host/insight/insight.test.ts:51: needs a clear reason and another agent with room |
| host/intelligence.rs | `a_rewritten_conversation_is_not_an_expired_cache` | a rewritten conversation is not an expired cache | unit: host/insight/insight.test.ts:83: a rewritten conversation is not an expired cache |
| host/intelligence.rs | `imports_are_validated_deduplicated_and_last_writer_wins` | imports are validated deduplicated and last writer wins | unit: host/insight/insight.test.ts:126: hold known fields only, and the newest copy wins |
| host/intelligence.rs | `a_peer_batch_skips_bad_rows_and_fits_the_body_limit` | a peer batch skips bad rows and fits the body limit | unit: host/insight/insight.test.ts:140: from a linked desktop skip a bad row, and a batch fits one request |
| host/intelligence.rs | `a_session_advisor_beats_the_setting_and_null_clears_it` | a session advisor beats the setting and null clears it | unit: host/insight/insight.test.ts:109: chosen for a session beats the setting, and null clears it |
| host/intelligence.rs | `a_rewind_marks_the_undone_turns_and_busts_the_cache` | a rewind marks the undone turns and busts the cache | unit: host/insight/insight.test.ts:151: measure a turn, what broke its cache, and forget what a rewind undid |
| host/intelligence/asymmetric.rs | `recursion_ban_blocks_subagent_asymmetric_calls` | recursion ban blocks subagent asymmetric calls | PENDING |
| host/intelligence/asymmetric.rs | `offload_fix_refuses_read_only_parent` | offload fix refuses read only parent | PENDING |
| host/intelligence/asymmetric.rs | `worker_selection_prefers_small_model_for_scout_and_main_for_verify` | worker selection prefers small model for scout and main for verify | PENDING |
| host/intelligence/asymmetric.rs | `strong_worker_honors_preferred_advisor_unless_explicitly_overridden` | strong worker honors preferred advisor unless explicitly overridden | PENDING |
| host/intelligence/asymmetric.rs | `workers_honor_model_only_requests_and_skip_broken_harnesses` | workers honor model only requests and skip broken harnesses | PENDING |
| host/intelligence/asymmetric.rs | `expired_scout_never_creates_a_worker` | expired scout never creates a worker | PENDING |
| host/intelligence/asymmetric.rs | `auto_scout_skips_low_quota_and_never_uses_a_large_fallback` | auto scout skips low quota and never uses a large fallback | PENDING |
| host/intelligence/asymmetric.rs | `scout_model_setting_steers_or_disables_the_tool` | scout model setting steers or disables the tool | PENDING |
| host/intelligence/asymmetric.rs | `legacy_scout_false_migrates_to_scout_model_none_on_open` | legacy scout false migrates to scout model none on open | PENDING |
| host/intelligence/asymmetric.rs | `advisor_monitor_detects_failures_and_loops_without_false_positives` | advisor monitor detects failures and loops without false positives | unit: host/session/advisor-monitor.test.ts:33: nudges at the third failure in a row, with reads in between, then holds off |
| host/lsp/mod.rs | `reads_framed_messages_one_after_another` | reads framed messages one after another | contract: terminals: messages go both ways, to the socket that started it, and initialize gets the project's root |
| host/lsp/mod.rs | `a_lowercased_document_uri_gets_the_real_file_name_back` | a lowercased document uri gets the real file name back | unit: host/lsp/framing.test.ts:124: a lowercased document uri gets the real file name back |
| host/lsp/mod.rs | `server_uris_come_back_in_the_clients_form` | server uris come back in the clients form | unit: host/lsp/framing.test.ts:134: server uris come back in the clients form |
| host/lsp/mod.rs | `a_tsx_file_opens_as_typescriptreact` | a tsx file opens as typescriptreact | unit: host/lsp/framing.test.ts:154: a tsx file opens as typescriptreact |
| host/lsp/mod.rs | `each_language_has_one_server` | each language has one server | unit: host/lsp/lsp.test.ts:71: each language has one server |
| host/lsp/mod.rs | `initialize_is_pointed_at_the_project` | initialize is pointed at the project | contract: terminals: messages go both ways, to the socket that started it, and initialize gets the project's root |
| host/lsp/pool.rs | `workspace_guard_rejects_path_escape` | workspace guard rejects path escape | unit: host/lsp/pool.test.ts:133: workspace guard rejects path escape and untrusted worktrees |
| host/lsp/pool.rs | `root_markers_resolve_nested_project_roots_generically` | root markers resolve nested project roots generically | unit: host/lsp/pool.test.ts:172: root markers resolve nested project roots generically |
| host/lsp/pool.rs | `formatters_produce_compact_bounded_output` | formatters produce compact bounded output | unit: host/lsp/pool.test.ts:184: formatters produce compact bounded output |
| host/lsp/pool.rs | `fake_lsp_handles_server_requests_syncs_disk_waits_for_fresh_diagnostics_and_reaps_idle` | fake lsp handles server requests syncs disk waits for fresh diagnostics and reaps idle | unit: host/lsp/pool.test.ts:231: handles server requests, syncs disk, waits for fresh diagnostics, runs tools, and reaps idle |
| host/mod.rs | `startup_does_not_attach_to_the_parent_agents_host` | startup does not attach to the parent agents host | unit: host/core/core.test.ts:234: a new app does not attach to its parent agent |
| host/mod.rs | `web_notices_wait_for_the_last_window_and_skip_child_threads` | web notices wait for the last window and skip child threads | contract: events: a socket that closes stops counting as visible, and the last visible one decides; events: a subagent's news stays with its parent |
| host/mod.rs | `saving_a_setting_never_resets_the_others_when_one_is_unreadable` | saving a setting never resets the others when one is unreadable | contract: settings: a saved key this build cannot read costs no other setting, and stays as it was |
| host/mod.rs | `the_guard_resolves_a_path_before_it_compares` | the guard resolves a path before it compares | contract: files: a link out of the project is followed and refused |
| host/mod.rs | `a_link_cannot_smuggle_a_path_out_of_the_folders_the_host_may_use` | a link cannot smuggle a path out of the folders the host may use | contract: files: a link out of the project is followed and refused |
| host/mod.rs | `a_system_folder_is_never_a_workspace` | a system folder is never a workspace | contract: threads: a folder that is gone, a file, a system folder and home are refused |
| host/mod.rs | `a_folder_outside_home_needs_the_orchestrate_scope` | a folder outside home needs the orchestrate scope | contract: threads: without the orchestrate scope, only a folder the host already works in |
| host/mod.rs | `the_advert_is_private_from_the_moment_it_exists` | the advert is private from the moment it exists | unit: host/core/core.test.ts:267: the advert is private, whole and leaves nothing beside it |
| host/mod.rs | `clean_generated_title_strips_quotes_period_and_caps_length` | clean generated title strips quotes period and caps length | unit: host/core/core.test.ts:281: drops quotes and the period, and is at most 120 characters |
| host/mod.rs | `regenerate_title_rejects_missing_and_empty_sessions` | regenerate title rejects missing and empty sessions | contract: threads: threads.regenerateTitle needs a session with messages |
| host/outbox.rs | `a_newer_copy_takes_the_place_of_the_one_waiting` | a newer copy takes the place of the one waiting | contract: events: gets the latest of each entry when it reads again, not every step |
| host/outbox.rs | `terminal_output_all_goes_out` | terminal output all goes out | unit: host/server/server.test.ts:159: terminal output all goes out |
| host/outbox.rs | `an_entry_keeps_how_it_came` | an entry keeps how it came | unit: host/server/server.test.ts:164: an entry keeps how it came |
| host/outbox.rs | `a_cut_drops_the_rows_it_takes_and_stays_ahead_of_the_new_ones` | a cut drops the rows it takes and stays ahead of the new ones | unit: host/server/server.test.ts:169: a cut drops the rows it takes and stays ahead of the new ones |
| host/outbox.rs | `a_turn_ends_after_its_last_words` | a turn ends after its last words | unit: host/server/server.test.ts:175: a turn ends after its last words |
| host/outbox.rs | `a_question_comes_after_the_words_before_it` | a question comes after the words before it | unit: host/server/server.test.ts:181: a question comes after the words before it, and a message is shown before it leaves the queue |
| host/outbox.rs | `a_message_is_in_the_conversation_before_it_leaves_the_queue` | a message is in the conversation before it leaves the queue | unit: host/server/server.test.ts:181: a question comes after the words before it, and a message is shown before it leaves the queue |
| host/outbox.rs | `a_session_removed_and_added_again_stays` | a session removed and added again stays | unit: host/server/server.test.ts:188: a session removed and added again stays |
| host/outbox.rs | `a_snapshot_keeps_its_place` | a snapshot keeps its place | unit: host/server/server.test.ts:192: a snapshot keeps its place |
| host/outbox.rs | `leaving_a_conversation_drops_what_waits_for_it_but_not_its_row` | leaving a conversation drops what waits for it but not its row | unit: host/server/server.test.ts:199: leaving a conversation drops what waits for it but not its row |
| host/outbox.rs | `past_the_limit_the_rest_is_a_resync` | past the limit the rest is a resync | unit: host/server/server.test.ts:205: past the limit the rest is a resync |
| host/peers.rs | `the_client_lists_the_same_shared_settings` | the client lists the same shared settings | MISSING |
| host/peers.rs | `peer_origin_accepts_tailscale_and_loopback_only` | peer origin accepts tailscale and loopback only | unit: host/peers/peers.test.ts:12: peer origins accept only tailscale and loopback |
| host/peers.rs | `lww_settings_sync_propagates_shared_keys_and_ignores_local_keys` | lww settings sync propagates shared keys and ignores local keys | unit: host/peers/sync.test.ts:11: LWW settings propagate shared keys, backfill non-defaults and ignore local keys |
| host/peers.rs | `preexisting_non_default_settings_sync_without_prior_sync_rows` | preexisting non default settings sync without prior sync rows | unit: host/peers/sync.test.ts:11: LWW settings propagate shared keys, backfill non-defaults and ignore local keys |
| host/peers.rs | `skills_sync_propagates_install_toggle_and_uninstall` | skills sync propagates install toggle and uninstall | unit: host/peers/sync.test.ts:45: skills propagate installation, updates and tombstones; future clocks remain editable |
| host/peers.rs | `direct_sync_keeps_the_other_desktops_checkpoint_after_it_goes_away` | direct sync keeps the other desktops checkpoint after it goes away | MISSING |
| host/peers.rs | `three_host_mesh_links_bidirectionally_propagates_and_invites_transitively` | three host mesh links bidirectionally propagates and invites transitively | unit: host/peers/links.test.ts:110: three desktops: links go both ways, settings and sessions travel on, and one brokers an invite to another |
| host/peers.rs | `unlinking_from_either_side_revokes_both_link_tokens` | unlinking from either side revokes both link tokens | contract: peers: peers.unlink removes the link on both ends and revokes the tokens; peers: unlinking from the side that was linked to revokes both tokens too |
| host/peers.rs | `linking_again_without_a_backlink_replaces_the_old_token_and_still_unlinks` | linking again without a backlink replaces the old token and still unlinks | unit: host/peers/links.test.ts:156: linking again without an address to give replaces the old token and still unlinks |
| host/peers.rs | `a_host_its_peer_stops_naming_is_forgotten_and_never_passed_on` | a host its peer stops naming is forgotten and never passed on | unit: host/core/core.test.ts:533: forgetting one forgets those heard of through it |
| host/peers.rs | `a_remote_unlink_revokes_the_callers_token_but_not_someone_elses_link` | a remote unlink revokes the callers token but not someone elses link | unit: host/peers/peers.test.ts:132: caller identity pins sync and remote unlink cannot remove another peer |
| host/peers.rs | `clients_hear_that_a_reachable_peer_moved` | clients hear that a reachable peer moved | unit: host/peers/links.test.ts:187: clients hear that a desktop came back, and hear only once that it is away |
| host/peers.rs | `a_host_back_at_an_address_with_a_new_id_replaces_its_old_row` | a host back at an address with a new id replaces its old row | MISSING |
| host/peers.rs | `discovered_peer_keeps_advertised_reachability` | discovered peer keeps advertised reachability | MISSING |
| host/peers.rs | `unlinking_a_peer_also_revokes_its_desktop_window_device` | unlinking a peer also revokes its desktop window device | unit: host/peers/links.test.ts:213: unlinking takes that desktop's window along, and leaves the window of another one with its name |
| host/peers.rs | `unlinking_a_peer_leaves_the_window_of_another_one_with_its_name` | unlinking a peer leaves the window of another one with its name | unit: host/peers/links.test.ts:213: unlinking takes that desktop's window along, and leaves the window of another one with its name |
| host/peers.rs | `closed_sessions_sync_with_peers_and_clear_when_reopened` | closed sessions sync with peers and clear when reopened | MISSING |
| host/peers.rs | `future_lww_timestamps_are_clamped_and_local_edits_do_not_overflow` | future lww timestamps are clamped and local edits do not overflow | unit: host/peers/wire.test.ts:21: future timestamps are clamped and ties use origins |
| host/peers.rs | `a_backlink_that_cannot_prove_possession_leaves_an_existing_link_untouched` | a backlink that cannot prove possession leaves an existing link untouched | unit: host/peers/peers.test.ts:29: an unproven backlink cannot redirect or replace an existing link |
| host/peers.rs | `an_unrelated_device_cannot_unlink_a_peer_with_no_return_device` | an unrelated device cannot unlink a peer with no return device | unit: host/peers/peers.test.ts:132: caller identity pins sync and remote unlink cannot remove another peer |
| host/peers.rs | `sync_peer_pins_reply_sender_to_the_called_peer` | sync peer pins reply sender to the called peer | unit: host/peers/peers.test.ts:69: sync pins reply sender, never falls back to old routes and prunes transitive discovery |
| host/peers.rs | `sync_peer_never_posts_v2_payloads_to_an_old_sync_route` | sync peer never posts v2 payloads to an old sync route | unit: host/peers/peers.test.ts:69: sync pins reply sender, never falls back to old routes and prunes transitive discovery |
| host/push.rs | `an_endpoint_cannot_hide_a_local_host` | an endpoint cannot hide a local host | contract: settings: what is no push service, or no key, is refused; settings: a subscription is kept, replaced by endpoint, and removed |
| host/push.rs | `a_browser_opens_what_it_is_sent` | a browser opens what it is sent | unit: host/push.test.ts:68: opens in the browser it was sent to |
| host/push.rs | `the_vapid_token_names_the_push_origin_and_verifies_with_its_key` | the vapid token names the push origin and verifies with its key | unit: host/push.test.ts:76: is signed for the push service |
| host/push.rs | `a_long_notice_is_cut_at_a_character` | a long notice is cut at a character | unit: host/push.test.ts:86: carries at most 2000 bytes of text, cut at a character |
| host/push.rs | `keys_are_checked_before_they_are_kept` | keys are checked before they are kept | contract: settings: what is no push service, or no key, is refused |
| host/replication.rs | `relay_survives_restarts_and_accepts_a_late_undo_once` | relay survives restarts and accepts a late undo once | unit: host/peers/replication.test.ts:44: relay accepts late undo once; overwrite invalidates close and tombstones win |
| host/replication.rs | `overwriting_the_same_position_invalidates_a_close_and_tombstones_win` | overwriting the same position invalidates a close and tombstones win | unit: host/peers/replication.test.ts:44: relay accepts late undo once; overwrite invalidates close and tombstones win |
| host/replication.rs | `missing_blocks_roll_back_and_a_retried_continuation_keeps_one_local_history` | missing blocks roll back and a retried continuation keeps one local history | unit: host/peers/replication.test.ts:89: missing blocks roll back; a continuation is idempotent even after a newer checkpoint |
| host/replication.rs | `a_newer_title_accepts_late_history_but_a_rewind_or_unlink_discards_it` | a newer title accepts late history but a rewind or unlink discards it | unit: host/peers/replication.test.ts:122: a newer title accepts late history but rewind and unlink discard it |
| host/replication.rs | `needs_you_accepts_offline_close_and_working_rejection_advances_guard` | needs you accepts offline close and working rejection advances guard | unit: host/peers/replication.test.ts:146: needsYou accepts offline close but working rejection advances guard |
| host/replication.rs | `continuation_retry_succeeds_even_after_replica_advances_to_newer_checkpoint` | continuation retry succeeds even after replica advances to newer checkpoint | unit: host/peers/replication.test.ts:89: missing blocks roll back; a continuation is idempotent even after a newer checkpoint |
| host/replication.rs | `peer_block_read_serves_only_own_published_checkpoint_blocks` | peer block read serves only own published checkpoint blocks | contract: peers: /session-sync/v2 serves a linked peer its owner's rows and checkpoint blocks only |
| host/replication.rs | `peer_read_rejects_a_legacy_version_before_reading` | peer read rejects a legacy version before reading | contract: peers: /sync/v2 needs the version and an orchestrate token, and /sync alone is refused |
| host/replication.rs | `fresh_session_continued_from_string_does_not_break_inventory` | fresh session continued from string does not break inventory | unit: host/peers/replication.test.ts:239: fresh-session legacy metadata does not break inventory; untracked files are dirty |
| host/replication.rs | `untracked_files_count_as_dirty_but_ignored_ones_do_not` | untracked files count as dirty but ignored ones do not | unit: host/peers/replication.test.ts:239: fresh-session legacy metadata does not break inventory; untracked files are dirty |
| host/rpc.rs | `a_subagent_is_closed_with_the_session_it_works_for` | a subagent is closed with the session it works for | contract: demo: closing a session stops its agent and subagents, and only a new message reopens it |
| host/rpc.rs | `a_parented_thread_does_not_inherit_the_default_effort` | a parented thread does not inherit the default effort | contract: threads: takes the model, effort and permission asked for, and the new-session defaults otherwise |
| host/rpc.rs | `hello_rejects_missing_and_mismatched_protocol_versions` | hello rejects missing and mismatched protocol versions | contract: transport: host.hello with a ${name} protocolVersion is refused |
| host/rpc.rs | `a_read_only_device_reads_the_harness_page_and_writes_nothing` | a read only device reads the harness page and writes nothing | contract: scopes: a device with only ${scope} gets past the check for those methods and no others |
| host/rpc.rs | `a_retry_of_a_command_id_returns_the_first_result_and_does_not_run_again` | a retry of a command id returns the first result and does not run again | contract: events: a retry returns the first result and does nothing more |
| host/rpc.rs | `a_retry_waits_for_the_call_that_holds_its_command_id` | a retry waits for the call that holds its command id | contract: events: two at once run once |
| host/rpc.rs | `opening_and_leaving_a_thread_tracks_who_is_viewing_it` | opening and leaving a thread tracks who is viewing it | unit: host/rpc/calls.test.ts:110: says who looks at it until they leave |
| host/rpc.rs | `a_client_that_asks_for_pictures_gets_the_conversation_without_them` | a client that asks for pictures gets the conversation without them | contract: threads: with lazyImages, pictures arrive empty and are asked for one by one |
| host/rpc.rs | `rewinding_files_refuses_a_checkpoint_from_another_folder` | rewinding files refuses a checkpoint from another folder | contract: threads: refuses files from another checkout, changing nothing |
| host/rpc.rs | `deleting_a_thread_takes_its_children_and_grandchildren` | deleting a thread takes its children and grandchildren | contract: threads: removes the session and its subagents, deepest first |
| host/rpc.rs | `a_whole_filesystem_is_no_workspace_for_a_thread_or_a_project` | a whole filesystem is no workspace for a thread or a project | contract: threads: a folder that is gone, a file, a system folder and home are refused; threads: projects.add refuses what is no usable folder |
| host/rpc.rs | `a_send_with_handoff_moves_an_idle_thread_and_preserves_effort` | a send with handoff moves an idle thread and preserves effort | contract: messages: with a handoff on an idle session: it moves and sends |
| host/server.rs | `a_growing_message_goes_out_as_what_was_added_and_anything_else_whole` | a growing message goes out as what was added and anything else whole | unit: host/server/server.test.ts:215: a growing message goes out as what was added, and anything else whole |
| host/server.rs | `only_the_local_desktop_can_release_an_idle_background_host` | only the local desktop can release an idle background host | contract: http: refused for a browser origin, a cookie, no token, a wrong token and a paired device; http: 409 while a turn is running, and while a terminal is open; demo: the desktop's update waits for a running turn, then the idle host exits cleanly |
| host/server.rs | `disabling_remote_access_rejects_forwarded_requests_but_keeps_local_access` | disabling remote access rejects forwarded requests but keeps local access | contract: http: with remote access off, a request carrying ${header} is 403 |
| host/server.rs | `only_loopback_and_tailnet_binds_are_safe` | only loopback and tailnet binds are safe | unit: host/server/server.test.ts:337: only loopback and tailnet addresses are listened to unasked |
| host/server.rs | `cross_origin_bearer_is_allowed_while_cross_origin_cookie_is_refused` | cross origin bearer is allowed while cross origin cookie is refused | contract: transport: a cookie from the origin ${origin} is refused with 403; transport: an explicit token is accepted from any origin |
| host/server.rs | `leaving_a_session_and_coming_back_run_in_order` | leaving a session and coming back run in order | MISSING partial: server.test.ts:199 covers leaving only |
| host/server.rs | `a_slow_socket_skips_to_the_latest_text` | a slow socket skips to the latest text | contract: events: gets the latest of each entry when it reads again, not every step |
| host/server.rs | `a_tool_result_goes_out_without_its_pictures` | a tool result goes out without its pictures | contract: threads: with lazyImages, pictures arrive empty and are asked for one by one |
| host/server.rs | `an_owed_resync_goes_out_once_the_client_reads_with_nothing_else_published` | an owed resync goes out once the client reads with nothing else published | MISSING partial: server.test.ts:205 checks the resync marker only |
| host/server.rs | `an_answer_goes_out_while_no_events_come` | an answer goes out while no events come | MISSING |
| host/server.rs | `a_closed_socket_ends_the_wait_for_room` | a closed socket ends the wait for room | MISSING |
| host/server.rs | `a_revoke_moves_the_epoch_an_open_socket_trusts` | a revoke moves the epoch an open socket trusts | contract: auth: a revoked device loses its socket before its next call is answered, and its token |
| host/server.rs | `locate_tailscale_falls_back_when_not_on_path` | locate tailscale falls back when not on path | unit: host/server/server.test.ts:616: is found where its app puts it when it is not on the PATH |
| host/server.rs | `parses_tailscale_status_json_dns_and_ipv4` | parses tailscale status json dns and ipv4 | MISSING |
| host/server.rs | `preflight_replies_with_private_network_access_header` | preflight replies with private network access header | contract: http: a private-network preflight is answered for |
| host/server.rs | `only_the_peer_itself_can_move_its_address_through_sync` | only the peer itself can move its address through sync | unit: host/peers/peers.test.ts:132: caller identity pins sync and remote unlink cannot remove another peer |
| host/session.rs | `session_meta_keeps_the_adapters_fields_beside_the_instructions` | session meta keeps the adapters fields beside the instructions | unit: host/session/ported/setup.test.ts:16: session metadata keeps adapter fields beside instructions |
| host/session.rs | `config_errors_fail_the_start_only_where_someone_answers_for_the_session` | config errors fail the start only where someone answers for the session | unit: host/session/ported/setup.test.ts:41: configuration refusal policy distinguishes main, delegated, native and side sessions |
| host/session.rs | `prompts_route_reviews_before_tool_discovery_without_changing_commands` | prompts route reviews before tool discovery without changing commands | PENDING |
| host/session.rs | `a_hidden_worktree_continuation_refreshes_the_cache_on_every_adapter` | a hidden worktree continuation refreshes the cache on every adapter | unit: host/session/ported/cache.test.ts:184: hidden worktree continuation refreshes cache even when token compaction is disabled |
| host/session.rs | `token_compaction_uses_fresh_context_and_runs_once_on_every_adapter` | token compaction uses fresh context and runs once on every adapter | unit: host/session/ported/cache.test.ts:22: compaction uses fresh context, observes the threshold, and cannot loop |
| host/session.rs | `token_compaction_respects_disabled_settings_and_queued_work` | token compaction respects disabled settings and queued work | unit: host/session/ported/cache.test.ts:51: disabled compaction and queued work both prevent automatic compaction |
| host/session.rs | `worker_returns_only_a_completed_turn` | worker returns only a completed turn | unit: host/session/ported/turns.test.ts:22: partial worker replies are never a successful result |
| host/session.rs | `read_only_worker_declines_permission_without_cancelling_turn` | read only worker declines permission without cancelling turn | unit: host/session/ported/requests.test.ts:106: bounded read-only workers decline without cancelling the prompt |
| host/session.rs | `full_access_answers_permission_without_asking_even_on_a_native_mode` | full access answers permission without asking even on a native mode | unit: host/session/ported/requests.test.ts:20: full access handles ordinary permissions, but mode switches remain manual |
| host/session.rs | `shutdown_records_explicit_stop_reason_and_defaults_to_stopped_when_active` | shutdown records explicit stop reason and defaults to stopped when active | unit: host/session/ported/turns.test.ts:40: explicit stop reasons survive a race with a completed turn |
| host/session.rs | `snoozed_codex_compacts_before_its_thirty_minute_cache_expires` | snoozed codex compacts before its thirty minute cache expires | unit: host/session/ported/cache.test.ts:67: snoozing does not prevent compaction in Codex's thirty-minute cache window |
| host/session.rs | `idle_compaction_runs_once_inside_the_cache_window` | idle compaction runs once inside the cache window | MISSING partial: cache.test.ts:90 covers disabled and small contexts only |
| host/session.rs | `a_compaction_without_cache_counts_keeps_the_known_lifetime` | a compaction without cache counts keeps the known lifetime | unit: host/session/ported/cache.test.ts:142: compact preserves known cache lifetime; read-only commands preserve its deadline |
| host/session.rs | `idle_compaction_limit_does_not_fail_the_user_turn` | idle compaction limit does not fail the user turn | unit: host/session/ported/cache.test.ts:123: an unattended idle compaction cannot fail a successful user turn |
| host/session.rs | `a_brief_is_written_while_the_queue_is_held_for_its_own_handoff` | a brief is written while the queue is held for its own handoff | unit: host/session/ported/queue.test.ts:160: brief runs through a hold; only the user's interrupt stops the queue |
| host/session.rs | `stopping_or_rewinding_settles_native_children_so_updates_are_not_blocked` | stopping or rewinding settles native children so updates are not blocked | unit: host/session/ported/children.test.ts:27: stopping or rewinding settles native children, retaining their final words |
| host/session.rs | `a_background_childs_words_do_not_start_a_turn_on_its_idle_parent` | a background childs words do not start a turn on its idle parent | unit: host/session/ported/children.test.ts:50: only the parent's own unprompted work starts a parent turn |
| host/session.rs | `a_request_still_open_when_its_turn_ends_is_answered` | a request still open when its turn ends is answered | unit: host/session/ported/requests.test.ts:44: an unanswered ACP request is settled when its turn ends |
| host/session.rs | `blocked_child_notifies_parent_and_only_redirects_a_live_request` | blocked child notifies parent and only redirects a live request | MISSING partial: requests.test.ts:166 proves notifyBlocked is called, not the redirect routing |
| host/session.rs | `a_redirect_rejects_once_and_never_picks_an_allow_or_a_saved_rejection` | a redirect rejects once and never picks an allow or a saved rejection | unit: host/session/ported/requests.test.ts:63: parent guidance never grants permission or saves a persistent rejection |
| host/session.rs | `a_redirect_declines_a_question_and_queues_the_guidance` | a redirect declines a question and queues the guidance | unit: host/session/ported/requests.test.ts:141: guidance declines a question and waits for the current turn |
| host/session.rs | `a_null_decline_id_is_a_plain_follow_up_and_a_stale_notice_is_dropped` | a null decline id is a plain follow up and a stale notice is dropped | unit: host/agents/subagents.test.ts:425: an empty decline id is a plain follow-up, and a notice about an answered request is dropped |
| host/session.rs | `reports_that_waited_out_a_turn_reach_the_parent_in_one` | reports that waited out a turn reach the parent in one | unit: host/agents/subagents.test.ts:445: reports that waited out a turn reach the parent in one |
| host/session.rs | `finished_subagents_are_not_compacted_while_idle` | finished subagents are not compacted while idle | unit: host/session/ported/cache.test.ts:109: finished subagents are not compacted while idle |
| host/session.rs | `read_only_commands_pause_the_idle_timer_and_resets_clear_it` | read only commands pause the idle timer and resets clear it | unit: host/session/ported/cache.test.ts:143: compaction keeps a known cache lifetime, context reads pause it, and resets clear it |
| host/session.rs | `native_compaction_shows_progress_and_keeps_the_reply` | native compaction shows progress and keeps the reply | unit: host/session/ported/compaction.test.ts:21: native compaction shows progress, retains replies and explains errors |
| host/session.rs | `codex_compaction_tool_calls_become_the_notice` | codex compaction tool calls become the notice | unit: host/session/ported/compaction.test.ts:44: Codex compact tool calls become one notice |
| host/session.rs | `a_native_compaction_the_turn_outlived_is_not_a_success` | a native compaction the turn outlived is not a success | unit: host/session/ported/compaction.test.ts:66: turn cancellation fails unfinished native compaction |
| host/session.rs | `compaction_failures_say_why` | compaction failures say why | unit: host/session/ported/compaction.test.ts:115: compaction failures explain why they failed |
| host/session.rs | `compact_commands_surface_both_acp_and_opencode_failures` | compact commands surface both acp and opencode failures | unit: host/session/ported/compaction.test.ts:80: both standard ACP and OpenCode compaction failures carry their reason |
| host/session.rs | `compaction_is_one_notice_across_adapters` | compaction is one notice across adapters | unit: host/session/ported/compaction.test.ts:98: compaction is one notice, without checkpoints or leaked summary text |
| host/session.rs | `a_message_stays_queued_until_there_is_a_session_to_take_it` | a message stays queued until there is a session to take it | unit: host/session/ported/queue.test.ts:39: a failed setup leaves its unsent message in the store |
| host/session.rs | `commands_left_in_a_dying_actor_land_in_the_store` | commands left in a dying actor land in the store | unit: host/session/ported/queue.test.ts:52: shutdown drains accepted commands, and refuses later ones |
| host/session.rs | `a_message_sent_as_an_actor_lets_go_is_kept_or_refused_but_never_lost` | a message sent as an actor lets go is kept or refused but never lost | unit: host/session/ported/queue.test.ts:52: shutdown drains accepted commands, and refuses later ones |
| host/session.rs | `a_release_an_ending_actor_never_ran_still_lifts_the_hold_and_keeps_its_message` | a release an ending actor never ran still lifts the hold and keeps its message | unit: host/session/ported/queue.test.ts:73: a release drained during shutdown still lifts its hold and prepends its message |
| host/session.rs | `what_waited_when_the_user_pressed_stop_stays_held_until_they_send` | what waited when the user pressed stop stays held until they send | contract: demo: a queue the user stopped stays held across a restart, until asked for |
| host/session.rs | `stop_holds_a_message_queued_for_another_agent` | stop holds a message queued for another agent | contract: demo: Stop holds queued handoffs, and each then reaches the agent it named |
| host/session.rs | `a_message_for_another_agent_waits_its_turn_and_never_goes_to_this_one` | a message for another agent waits its turn and never goes to this one | contract: demo: Stop holds queued handoffs, and each then reaches the agent it named; messages: with a handoff on a busy session: queued, or restarted when steering |
| host/session.rs | `stop_holds_the_queue_even_when_the_agent_ends_the_turn_with_an_error` | stop holds the queue even when the agent ends the turn with an error | unit: host/session/ported/queue.test.ts:90: stopping holds pending work even when the prompt fails |
| host/session.rs | `a_stop_while_the_session_moves_keeps_its_message_waiting_for_the_new_agent` | a stop while the session moves keeps its message waiting for the new agent | unit: host/session/ported/queue.test.ts:241: stop during a move keeps the released message waiting |
| host/session.rs | `a_stored_handoff_reaches_the_queue_once` | a stored handoff reaches the queue once | unit: host/session/ported/queue.test.ts:128: stored handoffs enter once and stay withdrawn |
| host/session.rs | `sending_a_message_for_another_agent_now_ends_the_turn_instead_of_joining_it` | sending a message for another agent now ends the turn instead of joining it | unit: host/session/ported/queue.test.ts:145: send queued handoff cancels the old turn without holding it as stopped |
| host/session.rs | `stopping_the_brief_for_a_queued_handoff_keeps_the_message_and_a_timeout_does_not` | stopping the brief for a queued handoff keeps the message and a timeout does not | MISSING partial: queue.test.ts:160 covers the user's interrupt, not the brief-stop and timeout cases |
| host/session.rs | `a_release_does_not_send_a_message_taken_back_meanwhile` | a release does not send a message taken back meanwhile | unit: host/session/ported/queue.test.ts:178: release cannot send a message removed while held |
| host/session.rs | `a_message_a_stopped_host_never_handed_over_goes_back_to_the_queue_once` | a message a stopped host never handed over goes back to the queue once | MISSING partial: queue.test.ts:213 proves recovery idempotency, not every rollback branch |
| host/session.rs | `stopping_a_turn_stops_its_checks_and_no_other_sessions` | stopping a turn stops its checks and no other sessions | unit: host/session/ported/turns.test.ts:136: interrupt cancels checks only for its own session |
| host/session.rs | `a_turn_a_rewind_dropped_cannot_fail_the_thread_it_left` | a turn a rewind dropped cannot fail the thread it left | unit: host/session/ported/steering.test.ts:92: a rewound turn cannot fail the thread it left |
| host/session.rs | `a_snapshot_holds_what_the_store_has_not_saved_yet` | a snapshot holds what the store has not saved yet | unit: host/session/ported/turns.test.ts:60: snapshot flushes published words before answering without waiting for the store |
| host/session.rs | `cleanup_requires_its_own_successful_turn` | cleanup requires its own successful turn | unit: host/session/ported/turns.test.ts:151: cleanup requires its own successful turn |
| host/session.rs | `a_held_queue_waits_and_its_release_goes_first` | a held queue waits and its release goes first | unit: host/session/ported/queue.test.ts:193: held queue waits and its release goes first |
| host/session.rs | `a_queued_message_follows_its_turn_without_the_session_reading_idle` | a queued message follows its turn without the session reading idle | unit: host/session/ported/turns.test.ts:75: queued turns start without publishing idle or sending a finished notification |
| host/session.rs | `codex_usage_limits_become_limited_turns_however_the_adapter_reports_them` | codex usage limits become limited turns however the adapter reports them | unit: host/session/ported/turns.test.ts:90: both streamed and error-only usage refusals become limited turns |
| host/session.rs | `starting_the_adapter_is_kept_as_the_turns_first_tool_call` | starting the adapter is kept as the turns first tool call | contract: messages: starting the agent is the first turn's first tool call |
| host/session.rs | `claude_hold_without_tools_waits_for_silence_or_a_closed_step` | claude hold without tools waits for silence or a closed step | unit: host/session/ported/steering.test.ts:108: Claude unprompted work waits for silence |
| host/session.rs | `claude_hold_times_out_only_after_thirty_minutes_without_activity_while_a_tool_runs` | claude hold times out only after thirty minutes without activity while a tool runs | unit: host/session/ported/steering.test.ts:128: Claude running tools time out only after thirty inactive minutes |
| host/session.rs | `a_steered_message_during_a_hold_is_sent_at_once` | a steered message during a hold is sent at once | unit: host/session/ported/steering.test.ts:149: steering outranks a hold, including a tool moved into the background |
| host/session.rs | `a_steer_sent_before_the_prompt_answers_is_not_held_behind_background_work` | a steer sent before the prompt answers is not held behind background work | unit: host/session/ported/steering.test.ts:149: steering outranks a hold, including a tool moved into the background |
| host/session.rs | `slash_command_always_queues_even_when_steer_is_requested` | slash command always queues even when steer is requested | contract: messages: a slash command is never steered: it queues |
| host/session.rs | `stopping_keeps_a_deferred_steer_in_the_queue` | stopping keeps a deferred steer in the queue | unit: host/session/ported/steering.test.ts:19: stopped deferred steering remains queued and sends only once |
| host/session.rs | `steers_wait_in_order_without_cancelling_the_running_prompt` | steers wait in order without cancelling the running prompt | unit: host/session/ported/steering.test.ts:38: deferred steers wait in order without cancelling the prompt |
| host/session.rs | `antigravity_steers_with_concurrent_prompt_and_defers_while_waiting` | antigravity steers with concurrent prompt and defers while waiting | MISSING partial: steering.test.ts:55 lacks the waiting-permission branch |
| host/session.rs | `every_adapter_declares_consistent_steering_and_live_negotiation` | every adapter declares consistent steering and live negotiation | MISSING partial: setup.test.ts:53 checks negotiation, not every attachment policy |
| host/session.rs | `interrupt_restart_steer_cancels_and_dispatches_immediately_without_stopped_notice` | interrupt restart steer cancels and dispatches immediately without stopped notice | unit: host/session/ported/steering.test.ts:73: interrupt-restart is not a user stop, even when cancellation is an RPC error |
| host/session.rs | `interrupt_restart_steer_dispatches_even_when_cancel_returns_rpc_error` | interrupt restart steer dispatches even when cancel returns rpc error | unit: host/session/ported/steering.test.ts:73: interrupt-restart is not a user stop, even when cancellation is an RPC error |
| host/session.rs | `repeated_failures_and_loops_nudge_advisor_invisibly` | repeated failures and loops nudge advisor invisibly | MISSING partial: events.test.ts:103 checks consecutive failures, not edit/execute loops |
| host/session.rs | `usage_pace_nudge_steers_with_visible_timeline_notice_and_peer_headroom` | usage pace nudge steers with visible timeline notice and peer headroom | unit: host/session/ported/steering.test.ts:207: usage pace is steered in with a notice on the timeline and the other agents |
| host/session.rs | `retry_echo_with_source_control_preference_does_not_duplicate_user_message` | retry echo with source control preference does not duplicate user message | unit: host/session/ported/events.test.ts:30: a retry prompt echoed does not duplicate the user message (it.fails: expected failure, the engine still duplicates it) |
| host/session.rs | `agent_mentions_attach_after_streaming` | agent mentions attach after streaming | unit: host/session/ported/events.test.ts:46: GitHub mentions receive the assembled reply at turn completion |
| host/session.rs | `live_github_activity_attaches_only_successful_targets_and_respects_the_switch` | live github activity attaches only successful targets and respects the switch | unit: host/session/ported/events.test.ts:141: live GitHub activity attaches successful targets and respects the switch |
| host/session.rs | `native_subagent_is_projected_as_a_child_thread_with_live_entries` | native subagent is projected as a child thread with live entries | unit: host/session/ported/children.test.ts:73: native child projection keeps its prompt, internal steps and reply |
| host/session.rs | `antigravity_native_subagent_stays_working_until_it_reports_back` | antigravity native subagent stays working until it reports back | unit: host/session/ported/children.test.ts:158: a launch confirmation is not a child's final answer; prefixed tools route to it |
| host/session.rs | `a_session_that_shuts_down_ends_the_agents_its_own_agent_started` | a session that shuts down ends the agents its own agent started | unit: host/session/ported/children.test.ts:226: shutdown stops agents started by the session |
| host/session.rs | `a_refused_rate_limit_without_a_percentage_is_a_full_one` | a refused rate limit without a percentage is a full one | MISSING partial: events.test.ts:72 asserts the fraction/seconds boundary, not the usage-store conversion |
| host/session.rs | `codex_acp_standard_subagent_sessions_project_into_live_child_threads` | codex acp standard subagent sessions project into live child threads | unit: host/session/ported/children.test.ts:107: Codex ACP children keep their own session updates and terminal status |
| host/session.rs | `antigravity_prefixed_titles_and_forwarded_child_tools_project_cleanly` | antigravity prefixed titles and forwarded child tools project cleanly | unit: host/session/ported/children.test.ts:158: a launch confirmation is not a child's final answer; prefixed tools route to it |
| host/subagents.rs | `every_harness_can_delegate_to_every_harness_by_default_and_the_toggles_take_one_out` | every harness can delegate to every harness by default and the toggles take one out | unit: host/agents/subagents.test.ts:77: every harness can delegate to every harness by default, and the toggles take one out |
| host/subagents.rs | `stopping_a_child_takes_back_the_report_its_parent_has_not_read` | stopping a child takes back the report its parent has not read | unit: host/agents/subagents.test.ts:254: a report its parent has not read is taken back when the child is stopped |
| host/subagents.rs | `a_report_steered_into_the_turn_is_not_handed_over_again` | a report steered into the turn is not handed over again | unit: host/agents/subagents.test.ts:291: a report steered into the running turn is not handed over again |
| host/subagents.rs | `a_session_that_is_idle_before_its_first_message_has_not_ended_its_turn` | a session that is idle before its first message has not ended its turn | unit: host/agents/subagents.test.ts:380: a session that is idle before its first message has not ended its turn |
| host/subagents.rs | `a_report_reaches_the_parent_once_whichever_of_wait_and_the_watcher_sees_the_turn_end_first` | a report reaches the parent once whichever of wait and the watcher sees the turn end first | unit: host/agents/subagents.test.ts:266: a report reaches the parent once, whichever of wait and the watcher sees the turn end first |
| host/subagents.rs | `a_report_is_everything_the_child_said_in_its_last_turn` | a report is everything the child said in its last turn | unit: host/agents/subagents.test.ts:306: a report is everything the child said in its last turn |
| host/subagents.rs | `limited_subagent_reports_usage_limit_to_parent` | limited subagent reports usage limit to parent | unit: host/agents/subagents.test.ts:332: what came of a turn that hit a limit or failed says so |
| host/subagents.rs | `spawn_effort_is_checked_against_what_the_model_offers` | spawn effort is checked against what the model offers | unit: host/agents/subagents.test.ts:359: spawn effort and model are only checked against what the child would actually run |
| host/subagents.rs | `spawn_refuses_an_effort_the_childs_model_does_not_offer` | spawn refuses an effort the childs model does not offer | unit: host/agents/subagents.test.ts:359: spawn effort and model are only checked against what the child would actually run |
| host/subagents.rs | `spawn_model_only_checks_a_model_the_child_would_actually_run` | spawn model only checks a model the child would actually run | unit: host/agents/subagents.test.ts:359: spawn effort and model are only checked against what the child would actually run |
| host/terminals.rs | `a_cwd_outside_what_the_host_may_open_is_refused` | a cwd outside what the host may open is refused | contract: terminals: a shell that cannot start is a failure, and an outside folder forbidden |
| host/terminals.rs | `a_terminals_output_goes_to_the_socket_that_opened_it_to_its_last_word` | a terminals output goes to the socket that opened it to its last word | contract: terminals: a shell in the folder, whose output reaches the socket that opened it and no other; terminals: resize is taken, and an exit reports its code |
| host/terminals.rs | `a_terminal_whose_socket_closed_while_it_opened_is_ended` | a terminal whose socket closed while it opened is ended | unit: host/terminals/terminals.test.ts:44: a device without terminal scope and a socket already gone leave nothing running |
| host/terminals.rs | `a_device_without_the_terminal_scope_cannot_open_one` | a device without the terminal scope cannot open one | contract: scopes: a device with no scope is refused every method, by the name of the scope it lacks |
| host/usage.rs | `changing_model_groups_replaces_only_the_reporting_harness` | changing model groups replaces only the reporting harness | unit: host/usage/usage.test.ts:27: replaces only its own agent |
| host/usage.rs | `pace_compares_spending_with_the_share_of_the_window_that_passed` | pace compares spending with the share of the window that passed | contract: settings: the stored readings in harness order, each with its pace, also in the welcome |
| host/usage.rs | `a_harness_is_asked_again_only_after_its_own_interval` | a harness is asked again only after its own interval | unit: host/usage/usage.test.ts:37: is taken again only after the agent |
| host/usage.rs | `limits_for_and_usage_overview_handle_split_pools_and_freshness` | limits for and usage overview handle split pools and freshness | unit: host/usage/usage.test.ts:89: are its most specific group; host/usage/usage.test.ts:105: is judged by model group, and never from an old or expired reading |
| host/watch.rs | `a_burst_too_wide_to_list_reports_the_whole_root` | a burst too wide to list reports the whole root | unit: host/files/watch.test.ts:10: a burst too wide to list reports the whole root |
| host/watch.rs | `a_changed_file_is_reported_relative_to_its_root_and_git_is_not` | a changed file is reported relative to its root and git is not | contract: events: filesChanged names what moved under a project, but not what git ignores |
| host/watch.rs | `a_gitignored_file_is_not_reported` | a gitignored file is not reported | contract: events: filesChanged names what moved under a project, but not what git ignores |
| host/workers/architecture/digest.rs | `units_split_the_largest_folder_while_they_fit` | units split the largest folder while they fit | unit: host/files/components.test.ts:124: splits the largest folder while the units fit |
| host/workers/architecture/mod.rs | `the_outline_counts_imports_between_siblings_and_lists_files` | the outline counts imports between siblings and lists files | contract: files: export writes the map with each component's files |
| host/workers/architecture/tree.rs | `children_only_split_their_parents_files_and_empty_components_drop` | children only split their parents files and empty components drop | unit: host/files/components.test.ts:20: lets children only split their parent |
| host/workers/architecture/tree.rs | `a_proposal_is_checked_against_the_scan_and_keeps_ids_and_pins` | a proposal is checked against the scan and keeps ids and pins | unit: host/files/components.test.ts:35: checks a proposal against the scan and keeps ids and pins |
| host/workers/architecture/tree.rs | `zooming_replaces_only_that_components_children` | zooming replaces only that components children | unit: host/files/components.test.ts:71: replaces only that component |
| host/workers/architecture/tree.rs | `moves_go_to_any_level_and_survive_mapping_again` | moves go to any level and survive mapping again | unit: host/files/components.test.ts:81: moves to any level and survives mapping again |
| host/workers/architecture/tree.rs | `a_pinned_part_keeps_its_files_and_a_failed_breakdown_keeps_the_old_one` | a pinned part keeps its files and a failed breakdown keeps the old one | unit: host/files/components.test.ts:98: keeps a pinned part |
| host/workers/architecture/tree.rs | `ids_match_on_partitioned_files_and_dropped_parts_leave_no_orphans` | ids match on partitioned files and dropped parts leave no orphans | unit: host/files/components.test.ts:107: matches ids on partitioned files and leaves no orphans |
| host/workers/architecture/tree.rs | `slugs_are_plain` | architecture component ids are plain slugs | unit: host/files/components.test.ts:116: slugs plainly and reads a stored map back |
| host/workers/extras.rs | `skills_list_and_toggle_respect_global_and_project_scopes` | skills list and toggle respect global and project scopes | unit: host/rpc/skill-methods.test.ts:103: skills list and toggle respect global and project scopes |
| host/workers/extras.rs | `skills_repo_lists_skills_shipped_by_project` | skills repo lists skills shipped by project | contract: integrations: skills.repo lists what the project ships |
| host/workers/files.rs | `copying_a_link_copies_the_link_and_not_what_it_points_to` | copying a link copies the link and not what it points to | unit: host/files/entries.test.ts:60: changes a name's case and copies and deletes a linked folder as a link |
| host/workers/files.rs | `a_rename_may_change_only_the_case_but_never_replace_another_file` | a rename may change only the case but never replace another file | contract: files: never over another file, but a change of case goes through |
| host/workers/files.rs | `an_image_may_live_outside_the_projects_but_not_in_a_system_folder` | an image may live outside the projects but not in a system folder | contract: http: an image outside every project is served, unlike other files; http: an image in a system folder is 403 |
| host/workers/files.rs | `the_tree_creates_moves_copies_and_deletes_without_overwriting` | the tree creates moves copies and deletes without overwriting | contract: files: an empty file, or a folder; files: a taken name is a conflict, and what is there stays; files: moves a file, and a folder with what it holds; files: takes the first free name, the extension kept at the end; files: a file, and a folder with what it holds |
| host/workers/files.rs | `a_name_changes_case_and_a_linked_folder_is_copied_and_deleted_as_a_link` | a name changes case and a linked folder is copied and deleted as a link | contract: files: never over another file, but a change of case goes through; files: a link inside a copied folder is copied as a link |
| host/workers/files.rs | `a_save_over_newer_text_is_refused` | a save over newer text is refused | contract: files: with `expected`, only over that text |
| host/workers/files.rs | `deleting_a_link_leaves_its_target_and_a_root_is_never_deleted` | deleting a link leaves its target and a root is never deleted | contract: files: a link goes, not what it points at; files: never a project, a folder that holds one, or the data folder |
| host/workers/files.rs | `a_path_outside_home_projects_and_the_data_folder_is_refused` | a path outside home projects and the data folder is refused | contract: files: refusals: a folder, a missing file, a missing folder, outside |
| host/workers/files.rs | `a_listing_stays_inside_its_project` | a listing stays inside its project | contract: files: a path that leaves the root is refused, inside the host or not |
| host/workers/files.rs | `a_listing_keeps_ignored_entries_and_marks_them` | a listing keeps ignored entries and marks them | contract: files: folders first, then names ignoring case; dot files kept, .git left out, ignored ones marked |
| host/workers/files/architecture.rs | `resolves_module_declarations_and_multiline_imports_without_crossing_packages` | resolves module declarations and multiline imports without crossing packages | unit: host/files/architecture.test.ts:19: resolves module declarations and multiline imports without crossing packages |
| host/workers/files/architecture.rs | `resolves_only_local_targets_and_keeps_source_lines` | resolves only local targets and keeps source lines | unit: host/files/architecture.test.ts:37: resolves only local targets and keeps source lines |
| host/workers/files/architecture.rs | `resolves_relative_rust_paths_groups_and_binaries` | resolves relative rust paths groups and binaries | unit: host/files/architecture.test.ts:59: resolves relative Rust paths, groups and binaries |
| host/workers/files/architecture.rs | `uses_the_tsconfig_alias_and_never_climbs_above_the_root` | uses the tsconfig alias and never climbs above the root | unit: host/files/architecture.test.ts:98: uses the tsconfig alias and never climbs above the root |
| host/workers/files/architecture.rs | `follows_python_go_jvm_and_c_imports` | follows python go jvm and c imports | unit: host/files/architecture.test.ts:117: follows Python, Go, JVM and C imports |
| host/workers/files/architecture.rs | `unresolved_candidates_do_not_use_up_the_import_cap` | unresolved candidates do not use up the import cap | unit: host/files/architecture.test.ts:149: does not let unresolved candidates use up the import cap |
| host/workers/files/architecture.rs | `scans_source_folders_first_when_capped` | scans source folders first when capped | unit: host/files/architecture.test.ts:156: scans source folders first when capped |
| host/workers/files/architecture.rs | `indexes_paths_once_for_the_wire` | indexes paths once for the wire | unit: host/files/architecture.test.ts:164: indexes paths once for the wire |
| host/workers/git.rs | `a_diff_shows_where_a_link_points_and_never_reads_through_it` | a diff shows where a link points and never reads through it | MISSING |
| host/workers/git.rs | `a_checkpoint_lists_each_changed_untracked_file_once_and_untouched_ones_never` | a checkpoint lists each changed untracked file once and untouched ones never | contract: git: git.checkpointFiles lists everything that differs from a checkpoint now; threads: checkpointFiles leaves out an untracked file nothing touched |
| host/workers/git.rs | `a_crlf_checkout_of_an_lf_file_is_not_a_change_and_keeps_its_endings_when_reverted` | a crlf checkout of an lf file is not a change and keeps its endings when reverted | unit: host/git/diff.test.ts:40: does not count CRLF endings alone as a change to a checkpoint |
| host/workers/git.rs | `worktree_names_differ_for_sessions_made_together` | worktree names differ for sessions made together | unit: host/git/changes.test.ts:116: gives sessions made together different worktree names |
| host/workers/git.rs | `credits_leave_human_coauthors_and_code_examples_alone` | credits leave human coauthors and code examples alone | contract: git: agent credits are kept, unless attribution is off |
| host/workers/git.rs | `porcelain_entries_become_the_files_a_client_shows` | porcelain entries become the files a client shows | contract: git: each change with its two letters and line counts, from a subfolder too |
| host/workers/git.rs | `a_rename_git_only_expects_to_add_is_one_file` | a rename git only expects to add is one file | unit: host/git/status.test.ts:15: counts a rename git only expects to add as one file |
| host/workers/git.rs | `a_commit_by_shown_name_takes_staged_deletions_and_whole_renames` | a commit by shown name takes staged deletions and whole renames | contract: git: a staged deletion is committed by its name; git: a rename named by its new name takes the old one too |
| host/workers/git.rs | `a_diff_of_one_file_does_not_read_its_name_as_a_pattern` | a diff of one file does not read its name as a pattern | contract: git: one path is that file, not a pattern |
| host/workers/git.rs | `a_diff_carries_what_each_side_of_a_file_holds` | a diff carries what each side of a file holds | contract: git: unstaged and staged changes carry both sides; git: a binary file carries neither side |
| host/workers/git.rs | `a_commit_of_chosen_files_leaves_the_others_as_they_were` | a commit of chosen files leaves the others as they were | contract: git: only the paths named, leaving what else was staged |
| host/workers/git.rs | `review_combines_staged_and_unstaged_edits_and_rejects_stale_sides` | review combines staged and unstaged edits and rejects stale sides | contract: git: a review takes the last words of a file staged and then edited again; git: a file changed since the review stops the commit |
| host/workers/git.rs | `an_unborn_review_lists_both_staged_and_untracked_files` | an unborn review lists both staged and untracked files | contract: git: a review before the first commit lists staged and untracked files |
| host/workers/git.rs | `reviewed_renames_require_both_names_and_binary_changes_are_refused` | reviewed renames require both names and binary changes are refused | contract: git: reviewed paths must match, and a binary cannot be reviewed |
| host/workers/git.rs | `a_reviewed_file_path_cannot_capture_changes_inside_a_directory` | a reviewed file path cannot capture changes inside a directory | contract: git: a reviewed file cannot take along what took its place as a folder |
| host/workers/git.rs | `putting_a_file_back_refuses_one_that_changed_since` | putting a file back refuses one that changed since | contract: git: refused when the file is not as expected |
| host/workers/git.rs | `paths_may_not_climb_out_of_the_folder_they_are_in` | paths may not climb out of the folder they are in | contract: git: a path that climbs out is refused, more strictly for a review; git: a path outside the folder is refused |
| host/workers/git.rs | `switching_to_a_name_that_reads_as_an_option_is_a_bad_request` | switching to a name that reads as an option is a bad request | contract: git: bad branch names are refused before git runs |
| host/workers/github_pane.rs | `list_rows_carry_everything_the_column_draws` | list rows carry everything the column draws | MISSING |
| host/workers/github_pane.rs | `the_filters_become_one_scoped_search` | the filters become one scoped search | unit: host/rpc/github-methods.test.ts:22: the filters become one scoped search |
| host/workers/github_pane.rs | `a_change_with_nothing_in_it_is_refused` | a change with nothing in it is refused | contract: integrations: an issue needs a title, and each worded change its words |
| host/workers/github_pane.rs | `a_bad_kind_or_state_is_a_bad_request` | a bad kind or state is a bad request | contract: integrations: items wants a known kind and state |
| host/workers/harnesses.rs | `every_declared_feature_is_listed_available_or_not` | every declared feature is listed available or not | unit: host/harness/page.test.ts:36: every declared feature is listed, available or not |
| host/workers/harnesses.rs | `the_last_enabled_harness_cannot_be_switched_off` | the last enabled harness cannot be switched off | contract: settings: harness.set refuses the last harness, another harness's path, a bad executable and a bad skill name |
| host/workers/harnesses.rs | `vibe_settings_round_trip_through_the_harness_page` | vibe settings round trip through the harness page | unit: host/harness/page.test.ts:56: vibe settings round trip through the harness page |
| host/workers/harnesses.rs | `a_page_only_writes_its_own_harness_settings` | a page only writes its own harness settings | contract: settings: harness.set refuses the last harness, another harness's path, a bad executable and a bad skill name |
| host/workers/harnesses.rs | `hidden_skills_are_parsed_by_the_pages_own_rule` | hidden skills are parsed by the pages own rule | unit: host/harness/page.test.ts:121: hidden skills are parsed by the page |
| host/workers/harnesses.rs | `parses_auth_status_outputs_for_every_harness` | parses auth status outputs for every harness | MISSING |
| host/workers/harnesses.rs | `maintenance_is_exclusive_until_the_action_ends` | maintenance is exclusive until the action ends | MISSING |
| host/workers/harnesses.rs | `enabling_an_installed_harness_preserves_registered_order` | enabling an installed harness preserves registered order | unit: host/harness/page.test.ts:164: enabling an installed harness preserves the registered order |
| host/workers/harnesses.rs | `an_update_keeps_a_disabled_harness_disabled` | an update keeps a disabled harness disabled | unit: host/rpc/harness-methods.test.ts:241: updating or a failed install leaves the switch as the user had it |
| host/workers/harnesses.rs | `every_harness_declares_an_install_command` | every harness declares an install command | unit: host/harness/page.test.ts:171: every harness declares an install command, and only antigravity updates itself |
| host/workers/harnesses.rs | `only_antigravity_self_updates` | only antigravity self updates | unit: host/harness/page.test.ts:171: every harness declares an install command, and only antigravity updates itself |
| host/workers/harnesses.rs | `the_installer_refuses_an_existing_antigravity_cli` | the installer refuses an existing antigravity cli | unit: host/rpc/harness-methods.test.ts:281: an existing antigravity is left to update itself |
| host/workers/harnesses.rs | `uninitialized_or_errored_harnesses_expose_no_models` | uninitialized or errored harnesses expose no models | unit: host/harness/page.test.ts:129: a harness that was not reported or has a problem offers no models |
| host/workers/jobs.rs | `only_exhausted_windows_block_resume_and_refresh_cannot_erase_the_deadline` | only exhausted windows block resume and refresh cannot erase the deadline | unit: host/jobs.test.ts:16: waits for the spent window only, and a newer reading cannot erase its reset |
| host/workers/jobs.rs | `unrelated_model_pools_cannot_resume_or_delay_a_session` | unrelated model pools cannot resume or delay a session | unit: host/jobs.test.ts:37: is not held up by another model group |
| host/workers/jobs.rs | `one_session_can_carry_on_at_its_reset_and_the_ask_ends_with_that_limit` | one session can carry on at its reset and the ask ends with that limit | unit: host/jobs.test.ts:47: carries on at its reset when asked to, for that limit only |
| host/workers/jobs.rs | `a_snooze_that_passed_ends_on_its_own` | a snooze that passed ends on its own | contract: threads: a snooze that has passed wakes the session up |
| host/workers/platform.rs | `editors_round_trip_through_their_ids` | editors round trip through their ids | unit: host/rpc/platform-methods.test.ts:23: editors round trip through their ids |
| host/worktrees.rs | `a_session_moves_into_a_new_worktree_asks_about_files_left_behind_and_comes_home` | a session moves into a new worktree asks about files left behind and comes home | contract: worktrees: to a new named worktree: the session moves, says so, and keeps its conversation; worktrees: uncommitted files hold it back until forced; worktrees: back to main, and into a listed folder |
| host/worktrees.rs | `closing_keeps_a_merged_worktree_whose_ignored_files_exist_nowhere_else` | closing keeps a merged worktree whose ignored files exist nowhere else | contract: threads: keeps a merged worktree whose ignored file exists nowhere else |
| host/worktrees.rs | `a_busy_session_keeps_its_folder` | a busy session keeps its folder | contract: worktrees: refused while the session is busy |
| mcp/bridge.rs | `a_check_given_up_after_m4code_took_it_is_cancelled` | a check given up after m4code took it is cancelled | PENDING |
| mcp/bridge.rs | `requests_are_taken_once_answered_and_expire` | requests are taken once answered and expire | PENDING |
| mcp/mod.rs | `reviews_never_fall_back_to_agent_clis` | reviews never fall back to agent clis | PENDING |
| mcp/mod.rs | `worktree_guidance_matches_available_tools_before_discovery` | worktree guidance matches available tools before discovery | PENDING |
| mcp/mod.rs | `skill_triggering_guidance_applies_to_main_and_subagent_only` | skill triggering guidance applies to main and subagent only | PENDING |
| mcp/mod.rs | `instructions_encourage_file_links_and_generative_ui` | instructions encourage file links and generative ui | PENDING |
| mcp/mod.rs | `session_tools_give_the_instructions_their_server_will` | session tools give the instructions their server will | PENDING |
| mcp/mod.rs | `own_tools_are_known_by_the_titles_harnesses_give_them` | own tools are known by the titles harnesses give them | PENDING |
| mcp/mod.rs | `a_launch_exposes_its_workspace_and_only_registered_subagent_targets` | a launch exposes its workspace and only registered subagent targets | PENDING |
| mcp/mod.rs | `concurrent_and_partial_attach_writes_are_not_lost_or_read_early` | concurrent and partial attach writes are not lost or read early | PENDING |
| mcp/mod.rs | `link_session_rejects_bad_ids_and_self_links` | link session rejects bad ids and self links | PENDING |
| mcp/mod.rs | `architecture_tools_are_listed_and_answered_by_the_host_even_with_sessions_off` | architecture tools are listed and answered by the host even with sessions off | PENDING |
| mcp/mod.rs | `github_items_are_not_mcp_tools` | github items are not mcp tools | PENDING |
| mcp/mod.rs | `off_features_hide_tools_and_block_calls_from_reaching_host` | off features hide tools and block calls from reaching host | PENDING |
| mcp/mod.rs | `slim_profiles_strip_bloat_and_reduce_serialized_payload_size` | slim profiles strip bloat and reduce serialized payload size | PENDING |
| mcp/mod.rs | `instructions_encourage_advisor_and_always_prefer_m4code_tools` | instructions encourage advisor and always prefer m4code tools | PENDING |
| platform.rs | `a_rebuilt_path_lists_the_registry_first_and_keeps_the_rest_once` | a rebuilt path lists the registry first and keeps the rest once | unit: host/platform/platform.test.ts:34: rebuild a PATH with the fresh folders first and keep the rest once |
| platform.rs | `a_shells_path_is_found_between_the_markers` | a shells path is found between the markers | unit: host/platform/platform.test.ts:112: read a login shell |
| platform.rs | `directory_links_can_be_removed_with_live_or_missing_targets` | directory links can be removed with live or missing targets | unit: host/platform/platform.test.ts:225: are removed with live or missing targets, leaving the target alone |
| platform.rs | `containment_ignores_separator_style_and_trailing_slash` | containment ignores separator style and trailing slash | unit: host/platform/platform.test.ts:53: compare containment whatever the separators and trailing slash |
| shell/mod.rs | `recovery_budget_caps_burst_and_resets_after_window` | recovery budget caps burst and resets after window | PENDING |
| shell/mod.rs | `combos_are_spelled_the_way_the_client_registers_them` | combos are spelled the way the client registers them | PENDING |
| shell/mod.rs | `typed_keys_name_their_code` | typed keys name their code | PENDING |
| shell/mod.rs | `special_keys_are_named_by_key_code` | special keys are named by key code | PENDING |
| skills/mod.rs | `valid_names_and_sources_reject_traversal` | valid names and sources reject traversal | unit: host/skills/skills.test.ts:118: valid names and sources reject traversal |
| skills/mod.rs | `sync_links_only_active_harnesses_and_never_touches_user_folders` | sync links only active harnesses and never touches user folders | unit: host/skills/skills.test.ts:207: sync links only active harnesses and never touches user folders |
| skills/mod.rs | `antigravity_uses_real_copied_dirs_and_migrates_legacy_links` | antigravity uses real copied dirs and migrates legacy links | unit: host/skills/skills.test.ts:245: antigravity uses real copied dirs and migrates legacy links |
| skills/registry.rs | `locates_standard_nested_and_root_skills_and_keeps_sibling_files` | locates standard nested and root skills and keeps sibling files | unit: host/skills/registry.test.ts:64: locates standard nested and root skills and keeps sibling files |
| skills/registry.rs | `rejects_unsafe_relative_paths` | rejects unsafe relative paths | unit: host/skills/registry.test.ts:90: rejects unsafe relative paths |
| store/db.rs | `a_turn_keeps_its_place_until_a_rewind_cuts_it_off` | a turn keeps its place until a rewind cuts it off | MISSING |
| store/db.rs | `a_revoked_device_stops_hearing_push_notices` | a revoked device stops hearing push notices | unit: host/rpc/calls.test.ts:437: pairing opens, a device is revoked, and push is for paired devices |
| store/db.rs | `a_reordered_ledger_refuses_to_open` | a reordered ledger refuses to open | unit: host/store/db.test.ts:98: refuses a reordered ledger |
| store/db.rs | `a_newer_database_refuses_to_open` | a newer database refuses to open | unit: host/store/db.test.ts:109: refuses a newer database |
| store/db.rs | `handoffs_waiting_when_m4code_updates_join_the_queue` | handoffs waiting when m4code updates join the queue | unit: host/store/db.test.ts:136: moves handoffs waiting at an update into the queue |
| store/db.rs | `close_migration_preserves_old_rows_and_rewrites_replicas` | close migration preserves old rows and rewrites replicas | unit: host/store/db.test.ts:149: keeps old rows and rewrites replicas when closing replaces archiving |
| store/db.rs | `a_command_id_runs_once_and_a_retry_returns_its_result` | a command id runs once and a retry returns its result | contract: events: a retry returns the first result and does nothing more |
| store/db.rs | `a_messages_files_stay_with_its_entry_until_it_is_cut` | a messages files stay with its entry until it is cut | contract: http: a sent message keeps the ids of its files, and the agent gets its turn; http: a rewind that cuts a message lets go of its files |
| store/db.rs | `a_fork_keeps_its_files_when_the_session_it_came_from_is_deleted` | a fork keeps its files when the session it came from is deleted | contract: http: a sent message keeps the ids of its files, and the agent gets its turn |
| store/db.rs | `two_writers_of_a_threads_metadata_keep_each_others_keys` | two writers of a threads metadata keep each others keys | unit: host/store/db.test.ts:394: keep each writer |
| store/db.rs | `old_results_of_commands_about_no_thread_are_pruned` | old results of commands about no thread are pruned | unit: host/store/db.test.ts:230: prune old results about no thread, and release open claims |
| store/db.rs | `a_claim_whose_call_failed_is_free_for_a_retry` | a claim whose call failed is free for a retry | contract: events: a call that fails lets go of the id |
| store/db.rs | `each_write_touches_only_its_own_columns` | each write touches only its own columns | unit: host/store/db.test.ts:303: write only their own columns |
| store/db.rs | `a_generated_title_does_not_undo_a_rename` | a generated title does not undo a rename | unit: host/store/db.test.ts:337: do not let a generated title undo a rename |
| store/db.rs | `starting_a_turn_wakes_a_snoozed_closed_thread` | starting a turn wakes a snoozed closed thread | contract: threads: starting a turn wakes a snoozed session and reopens a closed one |
| store/db.rs | `entries_round_trip_and_truncate` | entries round trip and truncate | contract: threads: a session with a stopped agent reads from the store; threads: works on a session whose agent is stopped |
| store/db.rs | `an_entry_keeps_how_it_arrived_across_later_saves` | an entry keeps how it arrived across later saves | contract: demo: a retry keeps the origin the client gave it |
| store/db.rs | `a_queued_message_keeps_its_attachments_past_their_expiry` | a queued message keeps its attachments past their expiry | unit: host/store/db.test.ts:658: keep what a queued message names past its expiry |
| store/db.rs | `promoting_a_queued_message_puts_it_first` | promoting a queued message puts it first | unit: host/store/db.test.ts:610: puts follow-ups first, then by age, and promotes |
| store/db.rs | `deleting_a_thread_takes_its_rows` | deleting a thread takes its rows | contract: threads: removes the session and its subagents, deepest first |
| store/db.rs | `attached_github_items_deduplicate_update_detach_and_cap` | attached github items deduplicate update detach and cap | unit: host/store/db.test.ts:430: deduplicate, update, detach and cap |
| store/db.rs | `recent_threads_includes_closed_top_level_and_excludes_subagents` | recent threads includes closed top level and excludes subagents | unit: host/store/db.test.ts:373: list recent top-level sessions, closed ones too |
| store/db.rs | `a_device_keeps_what_its_client_said_it_is` | a device keeps what its client said it is | contract: auth: a paired device gets every scope but session, and is listed with what it said it is |
| store/settings.rs | `a_harness_keeps_its_last_commands_until_it_reports_others` | a harness keeps its last commands until it reports others | unit: host/store/settings.test.ts:23: keep a harness's last commands until it reports others |
| store/settings.rs | `claude_delegation_switches_merge_in_both_directions` | claude delegation switches merge in both directions | contract: settings: the two Claude delegation switches are on only together |
| store/settings.rs | `auto_compact_settings_default_on_at_400k_and_ignore_legacy_percentages` | auto compact settings default on at 400k and ignore legacy percentages | unit: host/store/settings.test.ts:69: default auto compaction on at 400k and ignore legacy percentages |
| store/settings.rs | `messages_mid_turn_steer_unless_the_user_chose_to_queue` | messages mid turn steer unless the user chose to queue | unit: host/store/settings.test.ts:77: steer messages sent mid-turn unless the user chose to queue |
| store/settings.rs | `two_names_of_one_setting_do_not_reset_the_others` | two names of one setting do not reset the others | unit: host/store/settings.test.ts:101: do not reset the others over two names of one setting |
| store/settings.rs | `one_unreadable_key_keeps_every_other_setting_and_its_saved_value` | one unreadable key keeps every other setting and its saved value | contract: settings: a saved key this build cannot read costs no other setting, and stays as it was |
| store/settings.rs | `uninitialized_harnesses_offer_no_fallback_models` | uninitialized harnesses offer no fallback models | unit: host/store/settings.test.ts:166: offer no models for a harness that has reported none, and only the ticked ones |
| store/settings.rs | `legacy_visual_feature_in_tools_off_is_ignored` | legacy visual feature in tools off is ignored | contract: settings: tools the MCP server no longer has are dropped from the list |
| ts_export.rs | `export_protocol` | ts-rs writes the client's protocol types | not applicable: it checks the ts-rs export of Rust types, which the TypeScript port does not have |

## Count

| Result | Rows |
| --- | --- |
| Mapped to a contract test (`contract:`, already in the ledger) | 103 |
| Mapped to a unit test in host/** or tests/** (`unit:`) | 315 |
| Not applicable, with the reason in its row | 1 |
| PENDING (mcp, bridge, asymmetric, shell, and one session MCP-guidance test) | 38 |
| MISSING (no new test checks the same rule; 12 have a partial match, named in their row) | 36 |
| Total | 493 |

A unit mapping cites the new test by file and line, with its title. It was written only after reading that title, or the
test body where the title was not enough. A `session.rs` line is mapped through the `session.rs:NNNN` comment in
`host/session/ported/*.test.ts` and in `host/agents/subagents.test.ts`. One mapping, `session.rs` 5639, points at a
test that is `it.fails`: it documents an engine bug that the port has not fixed yet.
