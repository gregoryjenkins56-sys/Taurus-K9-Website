# Client vet-record uploads

Signed-in clients upload from **Veterinary Records** in the portal. Staff with the
`reviewer` or `admin` role see every record under **Staff tools > Client vet records**.

Files go to a private R2 bucket through the `VET_RECORDS` binding:

    CLIENT BOARD & TRAIN VET RECORDS/BELLA/2026-12-24_RABIES_Smith_rabies-cert_a1b2c3d4.pdf

- PDF, JPG, PNG or HEIC, checked by file signature; 15 MB per file, 6 files per upload in the form,
  40 upload attempts per hour per user and IP.
- Dogs with the same name share a folder. Access is decided by the dog ID stored on each file,
  so households never see each other's records.
- Uploads and downloads are written to `audit_logs`. No database migration is needed.
- The bucket must stay private: do not enable its r2.dev URL or a public custom domain.
- Files are not malware-scanned and are never deleted automatically.

Live clients use the `preview` Wrangler environment, bucket `taurus-k9-vet-records`.
R2 must be enabled once on the Cloudflare account. If the deploy does not create the bucket, run
`npx wrangler r2 bucket create taurus-k9-vet-records`.
