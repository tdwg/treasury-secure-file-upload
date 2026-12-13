# TDWG Treasury Secure File Upload

This repository contains the backend for TDWG’s invitation-only payment request and receipt uploads. It validates invitations, provides the blank payment request form, and saves uploaded files to the assigned Google Drive subfolder. The front-end upload page lives in the [TDWG website repository](https://github.com/tdwg/website/secure-upload).

## Deployment

Pushes to this repository’s `main` branch automatically deploy through Cloud Build to the `tdwg-secure-upload` service in TDWG’s **Secure Upload** Google Cloud project. [Open the project in Google Cloud](https://console.cloud.google.com/run?project=secure-upload-517523)

## Inviting someone to upload

Create a subfolder directly inside the TDWG Treasurer Drive `RecieptUploads` Folder. Copy the ID after `/folders/` from the new subfolder’s URL and use it in place of `FOLDER_ID`.

| Site | Invitation link |
| --- | --- |
| Production | `https://www.tdwg.org/secure-upload/#key=FOLDER_ID` |
| Dev | `https://dev.tdwg.org/secure-upload/#key=FOLDER_ID` |
| Localhost | `http://127.0.0.1:4000/secure-upload/#key=FOLDER_ID` |