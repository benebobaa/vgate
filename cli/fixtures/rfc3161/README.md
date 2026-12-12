# RFC 3161 fixtures

Recorded with OpenSSL (`openssl ts`), offline, from a throwaway test CA and TSA created for this directory; no
time-stamp authority on the network was called. They are real RFC 3161 DER, so they exercise the parser on what a
production TSA sends, but the TSA and CA here are test authorities, never trusted by anything else.

- `anchor.json`: the data that was stamped (a `vgate.audit-anchor/1` record).
- `q.tsq.b64`: the TimeStampReq for it (SHA-256, `-cert`, nonce `0x57E849113B411D27`, in `nonce.hex`).
- `good.tsr.b64`: the granted TimeStampResp (policy 1.2.3.4.1, serial 2, signed by `tsa.crt`, issued by `ca.crt`).
- `rejected.tsr.b64`: a rejection (the query asked for a policy the TSA does not support), status 2, no token.
- `ca.crt`, `tsa.crt`: the test CA and the TSA certificate (id-kp-timeStamping, critical); `other-ca.crt`: an unrelated CA.

The DER files are stored base64 (`base64 -d <name>.b64 > <name>` gives the bytes OpenSSL wrote): the release binary
carries its runtime as UTF-8 text (cli/runtime.ts), which would corrupt raw DER.
