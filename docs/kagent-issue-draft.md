# [BUG] Controller exits on leader-election loss when long-lived connections half-die — transient network stalls should not terminate the process

## What happened?

The kagent controller (1.1.1, chart `kagent@1.1.1`, single replica) exits roughly every 30–60 minutes under conditions where its **existing** TCP connections silently stop delivering data, while new connections through the same window work fine. The pod restarts, interrupting every in-flight turn.

The exit path is client-go leader election: a lease renewal against the kube-apiserver fails with `context deadline exceeded (Client.Timeout exceeded while awaiting headers)`, retries within the `RetryDeadline` also stall, and the controller stops with `leader election lost` (exit code 1).

The same windows show **all** of the controller's long-lived outbound calls timing out together, not just the lease:

```json
{"level":"ERROR","msg":"failed to refresh Actor JWT signing keys","error":"failed to fetch remote JWK: Get \"https://idp.ate-system.svc/openid/v1/jwks\": context deadline exceeded (Client.Timeout exceeded while awaiting headers)"}
{"level":"ERROR","msg":"Reconciler error","controller":"remotemcpserver","err":"discover RemoteMCPServer tools: Failed to connect to MCP server: failed to connect MCP client: context deadline exceeded"}
{"level":"ERROR","msg":"Error retrieving lease lock","logger":"leaderelection","err":"Get \"https://10.96.0.1:443/apis/coordination.k8s.io/v1/namespaces/kagent/leases/<lock>?timeout=5s\": context deadline exceeded (Client.Timeout exceeded while awaiting headers)"}
{"level":"INFO","msg":"Failed to renew lease","logger":"leaderelection","err":"context deadline exceeded"}
{"level":"ERROR","msg":"controller stopped","error":"leader election lost"}
```

## Evidence that this is half-dead connections, not an outage

While a blackout was in progress, `netstat` inside the controller showed a lease request **stuck in the TCP Send queue of an ESTABLISHED connection** — the packet left the pod but the conntrack entry for the flow is gone, so it is never delivered or ACKed:

```
Proto Recv-Q Send-Q Local Address          Foreign Address          State
tcp        0    582 10.244.1.57:41392     100.110.146.125:6443     ESTABLISHED
```

That 582-byte Send-Q entry is a leader-election renewal that will sit there until the 5s client timeout fires. The connection is dead in the data path while remaining `ESTABLISHED` at both endpoints.

A 30-minute probe issuing **fresh** HTTPS requests from a pod in the same namespace, on the same node, to the same kube-apiserver service ran through three of these windows with zero failures (all responses < 300ms). Only connections that already existed when the blackout began stop delivering.

The node is healthy throughout (no kubelet events, no cilium agent errors, no CPU throttling, memory 80Mi of a 512Mi limit). We believe the trigger is Cilium conntrack entry eviction under table churn (the Cilium agent on this node carries ~11k conntrack entries; GC behavior is a known-weak area — cilium/cilium#5048), but the exact datapath mechanism matters less than the controller's reaction to it.

## Why this hurts

- Every exit **kills in-flight chat turns**: suspended session actors resume mid-turn, and the runtime's in-flight A2A reply is cut off (users see a turn that never completes).
- The crash loop compounds: 15 restarts over 8h in our cluster, each with a fresh-start reconnect/migration cycle.
- Nothing else is wrong at these moments: the database is reachable, the model provider is reachable, and the process is idle enough that a retry on a fresh connection would succeed (the probe proves new connections work).

## Expected behavior

A transient stall on one pooled HTTP/2 connection should not terminate the controller. Two specific asks, either of which would remove the failure mode:

1. **Make leader election resilient to a poisoned connection pool.** The k8s client's transport retries on a new connection when a request fails on a broken one — but the failure has to surface as a connection error first, and the 5s lease timeout turns it into `RetryDeadline` exhaustion instead. Options: a client with a slightly longer lease timeout and aggressive `TCPKeepAlive`/`HTTP2` PING settings for the leader-election client specifically, or renewing on a fresh connection after the first renewal failure.
2. **Degrade instead of exit.** When the lease cannot renew, kagent could shed the leadership role (stop reconcilers, fail safe) and keep serving the gRPC data plane (sessions, A2A, TaskStore) from its in-memory state, re-acquiring leadership when connectivity returns. Today the data plane goes down with the control loop, and in-flight turns are lost even though nothing they need has failed.

## Environment

- kagent: 1.1.1 (chart `ghcr.io/kagent-dev/kagent/helm/kagent:1.1.1`), single controller replica
- Agent Substrate: 1.1.0
- Kubernetes: Talos 1.37 (arm64), Cilium 1.20.6 with kube-proxy replacement
- Controller resources: cpu 2 limit, memory 512Mi (not throttled, ~80Mi used)
- Postgres: CNPG cluster, reachable and healthy throughout
- The pattern predates 1.1.1 — we saw the same clustered JWKS-refresh timeouts on 1.0.1 on a different node

## Reproduce

We do not have a minimal reproduction outside the cluster; the blackout correlates with high conntrack churn (many short-lived sandboxed actor workloads on the same node). The controller is the only workload affected because it is the only one holding many long-lived outbound connections with a 5s deadline attached to their health.

Happy to provide the full log timeline, the `netstat` capture, or to test a candidate patch on this cluster — it reproduces within about an hour, so turnaround on experiments is fast.
