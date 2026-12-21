//! Writes the wire types to `src/protocol/*.ts` (`just protocol`). Ignored by a plain `cargo test`, so tests never
//! rewrite the committed files.

use ts_rs::TS;

#[test]
#[ignore = "run by `just protocol`"]
fn export_protocol() {
    crate::protocol::replica::Replica::export_all().unwrap();
    crate::protocol::replica::ArchiveChange::export_all().unwrap();
    crate::protocol::github::export_all().unwrap();
    crate::protocol::harness_config::export_all().unwrap();
    crate::harness::permission::Permission::export_all().unwrap();
    crate::harness::thread::Entry::export_all().unwrap();
    crate::harness::thread::NoticeKind::export_all().unwrap();
    crate::harness::thread::NoticeEvent::export_all().unwrap();
    crate::harness::thread::ToolStatus::export_all().unwrap();
    crate::harness::thread::ToolContent::export_all().unwrap();
    crate::harness::thread::ToolCall::export_all().unwrap();
    crate::harness::thread::ToolDetails::export_all().unwrap();
    crate::harness::thread::PlanItem::export_all().unwrap();
    crate::harness::thread::Command::export_all().unwrap();
    crate::harness::thread::ConfigOption::export_all().unwrap();
    crate::harness::thread::TurnUsage::export_all().unwrap();
    crate::harness::thread::CacheUsage::export_all().unwrap();
    crate::protocol::HostDescriptor::export_all().unwrap();
    crate::protocol::ClientKind::export_all().unwrap();
    crate::protocol::Welcome::export_all().unwrap();
    crate::protocol::Project::export_all().unwrap();
    crate::protocol::ThreadStatus::export_all().unwrap();
    crate::protocol::ThreadSummary::export_all().unwrap();
    crate::protocol::ContextUse::export_all().unwrap();
    crate::protocol::LimitPolicy::export_all().unwrap();
    crate::protocol::ThreadDetail::export_all().unwrap();
    crate::protocol::ThreadState::export_all().unwrap();
    crate::protocol::PendingRequest::export_all().unwrap();
    crate::protocol::PermissionOption::export_all().unwrap();
    crate::protocol::QueuedMessage::export_all().unwrap();
    crate::protocol::EntryOrigin::export_all().unwrap();
    crate::protocol::Checkpoint::export_all().unwrap();
    crate::protocol::HarnessInfo::export_all().unwrap();
    crate::protocol::ModelInfo::export_all().unwrap();
    crate::protocol::UsageWindow::export_all().unwrap();
    crate::protocol::Pace::export_all().unwrap();
    crate::protocol::Event::export_all().unwrap();
    crate::protocol::NotifyKind::export_all().unwrap();
    crate::protocol::ErrorCode::export_all().unwrap();
    crate::protocol::RpcError::export_all().unwrap();
    crate::protocol::CreateThread::export_all().unwrap();
    crate::protocol::HandoffTarget::export_all().unwrap();
    crate::protocol::SendMessage::export_all().unwrap();
    crate::protocol::Attachment::export_all().unwrap();
    crate::protocol::DirEntry::export_all().unwrap();
    crate::protocol::Architecture::export_all().unwrap();
    crate::protocol::CodeSymbol::export_all().unwrap();
    crate::protocol::GitStatus::export_all().unwrap();
    crate::protocol::GitFile::export_all().unwrap();
    crate::protocol::WorktreeBase::export_all().unwrap();
    crate::protocol::WorktreeSession::export_all().unwrap();
    crate::protocol::WorktreeInfo::export_all().unwrap();
    crate::protocol::WorktreeList::export_all().unwrap();
    crate::protocol::WorktreeLeftovers::export_all().unwrap();
    crate::protocol::StoredWorktree::export_all().unwrap();
    crate::protocol::WorktreeSwitch::export_all().unwrap();
    crate::protocol::FileDiff::export_all().unwrap();
    crate::protocol::Device::export_all().unwrap();
    crate::protocol::Pairing::export_all().unwrap();
    crate::protocol::PeerSummary::export_all().unwrap();
    crate::protocol::PeerInvite::export_all().unwrap();
    crate::protocol::EditorChoice::export_all().unwrap();
    crate::protocol::ToolCheck::export_all().unwrap();
    crate::protocol::TailscaleCheck::export_all().unwrap();
    crate::protocol::SystemChecks::export_all().unwrap();
    crate::protocol::SkillInfo::export_all().unwrap();
    crate::protocol::SkillCatalogEntry::export_all().unwrap();
    crate::protocol::RepoSkillInfo::export_all().unwrap();
    crate::protocol::SkillsUpdateResult::export_all().unwrap();
    crate::harness::defaults::Effort::export_all().unwrap();
    crate::harness::acp::ElicitationKind::export_all().unwrap();
    crate::harness::acp::ElicitationOption::export_all().unwrap();
    crate::harness::acp::ElicitationField::export_all().unwrap();
    crate::harness::Harness::export_all().unwrap();
    crate::harness::SteeringMode::export_all().unwrap();
    // ts-rs types 64-bit integers as `bigint`, but JSON.parse yields numbers and every value fits in 2^53.
    let dir = std::path::Path::new(env!("TS_RS_EXPORT_DIR"));
    fix_dir(dir);
}

fn fix_dir(dir: &std::path::Path) {
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        if path.is_dir() {
            fix_dir(&path);
        } else if path.extension().is_some_and(|e| e == "ts") {
            let text = std::fs::read_to_string(&path).unwrap();
            let fixed = text.replace("bigint", "number");
            if fixed != text {
                std::fs::write(&path, fixed).unwrap();
            }
        }
    }
}
