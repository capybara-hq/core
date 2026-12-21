# H3 protocol checks

Run `bash docker/helm/test/conformance/offline.sh` from the repository root for the offline
checks. They use a local package build and simulated responses. No cluster is needed.

The disposable H3 smoke job runs `bash docker/helm/test/conformance.sh` after the model-fake turn.
It exports `ROOT`, `NS`, `KUBECONFIG`, `ORG`, `BASE`, `AGENT`, `WEB=http://localhost:3000` and
`JAR` (the temporary cookie file from login). Keep the same origin for login, API requests,
the signed POST to `/capybara` and the signed GET to `/capybara/<key>`. Only API requests use
the session cookie. The WebFetch fixture needs outbound HTTPS access to example.com.

Before exercising the protocols and again at completion, poll for up to 90 seconds for the
current Ready Pods of the capybara release (one API, one worker and two gateways). Each must
report available isolation and serve model-fake, object-store-s3 and h3-probe isolated.
Both heartbeat ages must be below three reconcile periods (180 seconds with H3's defaults).
