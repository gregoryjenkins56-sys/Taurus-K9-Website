# Client vet-record uploads

Signed-in clients upload from **Veterinary Records** in the portal. Staff with the
`reviewer` or `admin` role see every record under **Staff tools > Client vet records**.

Files go to a private R2 bucket through the `VET_RECORDS` binding:

    CLIENT BOARD & TRAIN VET RECORDS/BELLA/2026-12-24_RABIES_Smith_rabies-cert_a1b2c3d4.pdf

- PDF, JPG, PNG or HEIC, checked by file signature; 3.5 MB per file (`VET_SCAN_MAX_BYTES`), 6 files per upload in the form,
  40 upload attempts per hour per user and IP.
- Dogs with the same name share a folder. Access is decided by the dog ID stored on each file,
  so households never see each other's records.
- Uploads and downloads are written to `audit_logs`. No database migration is needed.
- The bucket must stay private: do not enable its r2.dev URL or a public custom domain.
- Files are never deleted automatically.

## Virus scanning

Each upload is sent to the Cloudmersive Virus Scan API before anything is written to R2. A file is saved
only after an explicit clean result. Unclean files are discarded and logged as `vet_record.blocked_by_scan`.
A missing key, timeout, quota limit or unexpected response rejects the upload. Files without a recorded
clean scan cannot be downloaded from the portal. The scanner receives the file with a generic name.

The key is the `CLOUDMERSIVE_API_KEY` entry in the Cloudflare account's Secrets Store, bound in `wrangler.jsonc`;
uploads stay closed if it is missing.
To accept larger files, move to a paid Cloudmersive plan and raise `VET_SCAN_MAX_BYTES` (15 MB maximum).

Live clients use the `preview` Wrangler environment, bucket `taurus-k9-vet-records`.
R2 must be enabled once on the Cloudflare account. If the deploy does not create the bucket, run
`npx wrangler r2 bucket create taurus-k9-vet-records`.
