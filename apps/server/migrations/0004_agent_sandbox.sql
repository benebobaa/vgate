-- M2b security round: where a runner's agent and re-check ran (docs/agents.md "Sandbox"). `docker` is the trusted
-- mode; `unsafe-worktree` means the agent and the pull request's code ran as the runner's own user and could read its
-- key. Recorded per claim, cleared when a lease expires and the job goes back to the queue.
ALTER TABLE jobs ADD COLUMN agent_sandbox text CHECK (agent_sandbox IN ('docker', 'unsafe-worktree'));
