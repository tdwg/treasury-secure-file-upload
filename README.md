# TDWG Treasury Secure File Upload

This repository contains the backend for TDWG’s invitation-only payment request and receipt uploads. It validates invitations, provides the blank payment request form, and saves uploaded files to the assigned Google Drive subfolder. The front-end upload page lives in the [TDWG website repository]([https://github.com/tdwg/website/secure-upload](https://github.com/tdwg/website/tree/master/secure-upload)). 

## Deployment

Pushes to this repository’s `main` branch automatically deploy through Cloud Build to the `tdwg-secure-upload` service in TDWG’s **[Secure Upload](https://console.cloud.google.com/run?project=secure-upload-517523)** Google Cloud project.
