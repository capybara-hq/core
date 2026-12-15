-- Single-login installations inherit PostgreSQL's default PUBLIC execution
-- privilege. Repeating this revoke preserves owner and split runtime grants.
REVOKE EXECUTE ON FUNCTION
  capybara.guard_device_create_intent(),
  capybara.guard_device_erasure_pass(),
  capybara.register_device_cleanup_digest(),
  capybara.guard_device_cleanup_work(),
  capybara.issue_device_orphan_ticket(),
  capybara.device_cleanup_platform_scope(),
  capybara.guard_device_cleanup_identity()
FROM PUBLIC;
