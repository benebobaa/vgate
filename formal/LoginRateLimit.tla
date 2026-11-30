--------------------------- MODULE LoginRateLimit ---------------------------
(***************************************************************************)
(* The sign-in rate limit of apps/server (src/ratelimit.ts, admit and the  *)
(* /auth/login handler in src/routes/auth.ts), for one counter key (the    *)
(* account + address pair; the address and account keys work the same).    *)
(*                                                                         *)
(*   reserve   INSERT ... ON CONFLICT (key, window_start) DO UPDATE SET    *)
(*             n = n + 1 RETURNING n: one atomic statement per attempt,    *)
(*             before any password work;                                   *)
(*   blocked   n above the hard cap refuses the attempt (429);             *)
(*   verify    the password check (its delay is timing only);              *)
(*   refund    a successful sign-in gives its reservation back: n - 1 in   *)
(*             the window the reservation counted in.                      *)
(*                                                                         *)
(* Windows are fixed 15-minute bins (date_bin); Tick moves to the next one *)
(* at any moment, also while attempts are in flight.                       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Attempts,   \* concurrent sign-in requests for the same key
  LIMIT,      \* the hard cap (RATE.pair)
  LastWindow  \* windows 0..LastWindow

Windows == 0..LastWindow

VARIABLES
  window,  \* the window now() falls in
  count,   \* rate_counters.n per window
  pc,      \* per attempt: "idle", "admitted" (reserved, under the cap), "verified" (password right), "done"
  resWin,  \* the window an attempt's reservation counted in (the window_start reserve returns)
  failed   \* ghost: per window, wrong passwords that were checked on a reservation of that window

vars == <<window, count, pc, resWin, failed>>

Init ==
  /\ window = 0
  /\ count = [w \in Windows |-> 0]
  /\ pc = [a \in Attempts |-> "idle"]
  /\ resWin = [a \in Attempts |-> 0]
  /\ failed = [w \in Windows |-> 0]

\* reserve + blocked: the statement increments and returns the new n atomically, so n counts every attempt
\* reserved before it, finished or not.
Reserve(a) ==
  /\ pc[a] = "idle"
  /\ count' = [count EXCEPT ![window] = @ + 1]
  /\ \E n \in {count[window] + 1} : pc' = [pc EXCEPT ![a] = IF n > LIMIT THEN "done" ELSE "admitted"]
  /\ resWin' = [resWin EXCEPT ![a] = window]
  /\ UNCHANGED <<window, failed>>

\* verifyPassword: right (the attempt goes on to its refund) or wrong (it counts as a failed guess).
Verify(a) ==
  /\ pc[a] = "admitted"
  /\ \/ /\ pc' = [pc EXCEPT ![a] = "verified"]
        /\ UNCHANGED failed
     \/ /\ pc' = [pc EXCEPT ![a] = "done"]
        /\ failed' = [failed EXCEPT ![resWin[a]] = @ + 1]
  /\ UNCHANGED <<window, count, resWin>>

\* refund: UPDATE rate_counters SET n = n - 1 WHERE key = ... AND n > 0 AND window_start = <the reservation's>.
Refund(a) ==
  /\ pc[a] = "verified"
  /\ LET w == resWin[a] IN count' = [count EXCEPT ![w] = IF @ > 0 THEN @ - 1 ELSE @]
  /\ pc' = [pc EXCEPT ![a] = "done"]
  /\ UNCHANGED <<window, resWin, failed>>

\* The clock crosses into the next window.
Tick ==
  /\ window < LastWindow
  /\ window' = window + 1
  /\ UNCHANGED <<count, pc, resWin, failed>>

Next ==
  \/ \E a \in Attempts : Reserve(a) \/ Verify(a) \/ Refund(a)
  \/ Tick

Spec == Init /\ [][Next]_vars

Symmetry == Permutations(Attempts)

-----------------------------------------------------------------------------
TypeOK ==
  /\ window \in Windows
  /\ count \in [Windows -> Nat]
  /\ pc \in [Attempts -> {"idle", "admitted", "verified", "done"}]
  /\ resWin \in [Attempts -> Windows]
  /\ failed \in [Windows -> Nat]

\* The limit holds under any concurrency: at most LIMIT wrong passwords are checked per key per window.
FailedChecksBounded == \A w \in Windows : failed[w] <= LIMIT
=============================================================================
