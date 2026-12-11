# Design

A bounded metadata scan indexes progressive MP4 samples and composition timestamps. A dedicated thread decodes HEVC P010, associates each presentation timestamp with its RPU uniforms, and executes the Dolby Vision GPU pipeline targeting SDR BT.709. Input sample and pending-frame counts are bounded. Only the latest RGBA frame is retained.

An external companion audio clock is authoritative. Monotonic serial numbers discard out-of-order messages; seek revisions and presentation epochs fence stale work. Clock extrapolation is limited to 250 ms. Hidden or paused sessions release decoder and GPU resources; restoring a presentation restarts at the nearest preceding sync sample. Closure cancels source reads and wakes presentation waiters.

The host transports raw RGBA over capability-scoped loopback HTTP and retains JSON RPC for control. It limits active sessions and concurrent long polls. Platform decoder failures are propagated; no fallback claims HDR output.
