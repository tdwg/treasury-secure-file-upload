# TDWG secure document upload

Jekyll publishes the recipient-facing page at `/secure-upload/`. The backend checks invitation keys, provides the blank TDWG payment form, and saves uploads in the assigned Drive subfolder. The address in the browser stays on the TDWG site throughout the submission.

## Local preview

With your usual `bundle exec jekyll serve --livereload` server running, open [the sample upload page](http://127.0.0.1:4000/secure-upload/#preview). Download the sample PDF and use it to try the upload. The preview runs in your browser and discards selected files. The plain [upload page](http://127.0.0.1:4000/secure-upload/) shows the invitation gate.

## Connect the Google backend

The TDWG website shows the upload page. Cloud Run runs the code that checks the invitation, retrieves the blank form, and saves the finished files in Drive. This is a one-time setup for the service. The commands below run in **Cloud Shell**, a terminal inside your browser. Your local Jekyll setup stays the same.

### 1. Create or select a Google Cloud project

Use the individual Google login that will manage the portal. This can be an existing login or one created for the portal. The Google Cloud project runs the upload service, and the existing shared drive holds the files. The person managing the project and the person managing Drive can be different. [Create a Google Cloud project](https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects) · [Manage shared drive access](https://developers.google.com/workspace/drive/api/guides/manage-shareddrives)

1. In **Google Cloud Console**, open the project picker and select **New Project**. Name it **TDWG Secure Upload**. Select **No organization** if you’re setting it up with an independent Google account and that option appears. If you already have a project for the portal, select it here. [Open Google Cloud Console](https://console.cloud.google.com/)
2. Link the billing account you’ll use for the portal. You can choose it when creating the project or go to **Billing → My projects** and select **Change billing** from the project’s menu. Any usage charges go to the billing account you link. [Link billing to a project](https://docs.cloud.google.com/billing/docs/how-to/modify-project)
3. With the project selected, click **Activate Cloud Shell** in the top bar. The person running the commands needs permission to enable APIs, manage service accounts and secrets, and deploy Cloud Run. [Cloud Run source deployment permissions](https://docs.cloud.google.com/run/docs/deploying-source-code#required_roles)

Run the sections in order in the same Cloud Shell tab. In the first two lines, replace the example values with the **project ID** shown in the project picker and the Cloud Run region TDWG wants to use.

```bash
tdwg_project='your-tdwg-project-id'
tdwg_region='us-central1'
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com iam.googleapis.com iamcredentials.googleapis.com \
  drive.googleapis.com secretmanager.googleapis.com --project "$tdwg_project"
```

### 2. Give the upload service its own Google identities

The runtime account runs the service. The Drive account gets access to the intake folders and blank form. The permission in the last command lets the runtime obtain a short-lived Drive credential. [Cloud Run service identity](https://docs.cloud.google.com/run/docs/securing/service-identity) · [Scoped access tokens](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken)

```bash
gcloud iam service-accounts create tdwg-upload-runtime --project "$tdwg_project"
gcloud iam service-accounts create tdwg-upload-drive --project "$tdwg_project"

tdwg_runtime_account="tdwg-upload-runtime@${tdwg_project}.iam.gserviceaccount.com"
tdwg_drive_account="tdwg-upload-drive@${tdwg_project}.iam.gserviceaccount.com"

gcloud iam service-accounts add-iam-policy-binding "$tdwg_drive_account" \
  --project "$tdwg_project" \
  --member "serviceAccount:$tdwg_runtime_account" \
  --role roles/iam.serviceAccountTokenCreator
printf 'Copy this address for the Drive sharing step: %s\n' "$tdwg_drive_account"
```

Have a manager of the existing shared drive open the parent intake folder in **Google Drive** and click **Share**. Add the email printed above with permission to add files to the intake subfolders (**Editor** if that is the label shown). Share the blank payment form with the same email as **Viewer**. Keep general access **Restricted**. If external sharing is blocked, the Workspace administrator for the organization that owns the shared drive controls whether the service account can be added. [Shared drive folder permissions](https://developers.google.com/workspace/drive/api/guides/manage-sharing)

### 3. Save the three Drive IDs privately

Open **Secret Manager** in the project you selected in step 1. Click **Create secret** for each row below, enter the name shown, and paste only the ID into **Secret value**. [Open Secret Manager](https://console.cloud.google.com/security/secret-manager)

| Secret name | Where to find its value |
| --- | --- |
| `tdwg-upload-drive-root` | Open the shared drive itself and copy the ID after `/folders/`. |
| `tdwg-upload-intake-parent` | Open the folder that holds all recipient subfolders and copy the ID after `/folders/`. |
| `tdwg-upload-form-id` | Open the blank Google Doc and copy the ID between `/document/d/` and the next slash. |

Back in Cloud Shell, run this block to create the signing secret for upload sessions and grant the runtime account access to all four secrets. [Use secrets from Cloud Run](https://docs.cloud.google.com/run/docs/configuring/services/secrets)

```bash
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create tdwg-upload-signing-secret \
  --project "$tdwg_project" --replication-policy automatic --data-file=-

for tdwg_secret in tdwg-upload-drive-root tdwg-upload-intake-parent \
  tdwg-upload-form-id tdwg-upload-signing-secret
do
  gcloud secrets add-iam-policy-binding "$tdwg_secret" --project "$tdwg_project" \
    --member "serviceAccount:$tdwg_runtime_account" \
    --role roles/secretmanager.secretAccessor
done
```

### 4. Upload the backend files and deploy

In your file manager, compress the entire [`_secure_upload` folder](.) into a ZIP named `tdwg-upload-backend.zip`. In Cloud Shell, use **More (⋮) → Upload** to upload the ZIP to your Cloud Shell home directory. This sends the source directly to Google Cloud. [Upload files in Cloud Shell](https://docs.cloud.google.com/shell/docs/uploading-and-downloading-files)

```bash
unzip ~/tdwg-upload-backend.zip -d ~/tdwg-upload-source
cd ~/tdwg-upload-source/_secure_upload
ls package.json server.mjs .gcloudignore
```

Cloud Build needs permission to build the uploaded source. Run this command to find the build account. [Cloud Build service account setup](https://docs.cloud.google.com/run/docs/configuring/services/build-service-account)

```bash
gcloud builds get-default-service-account --project "$tdwg_project" --region "$tdwg_region"
```

Replace `paste-build-account-email-here` below with the account email. If the output shows a path, copy the email after `/serviceAccounts/`.

```bash
tdwg_build_account='paste-build-account-email-here'
gcloud projects add-iam-policy-binding "$tdwg_project" \
  --member "serviceAccount:$tdwg_build_account" --role roles/run.builder
```

Deploy from the directory containing `package.json`. Public invocation lets a recipient’s browser reach the service without a Google sign-in. The service checks the invitation before returning the upload form or accepting files. [Deploy to Cloud Run from source](https://docs.cloud.google.com/run/docs/deploying-source-code) · [Allow public invocation](https://docs.cloud.google.com/run/docs/authenticating/public)

```bash
gcloud run deploy tdwg-secure-upload --source . \
  --project "$tdwg_project" --region "$tdwg_region" \
  --service-account "$tdwg_runtime_account" --no-invoker-iam-check \
  --set-env-vars "PORTAL_FRONTEND_ORIGIN=https://www.tdwg.org,PORTAL_DRIVE_ACCOUNT=$tdwg_drive_account" \
  --set-secrets "PORTAL_DRIVE_ROOT=tdwg-upload-drive-root:1,PORTAL_INTAKE_PARENT=tdwg-upload-intake-parent:1,PORTAL_FORM_ID=tdwg-upload-form-id:1,PORTAL_SECRET=tdwg-upload-signing-secret:1"
```

### 5. Connect the TDWG page and test it

1. Copy the **Service URL** printed by Cloud Run. Paste it between the quotes on the `upload_api_origin` line at the top of [secure-upload.html](../secure-upload.html), with no trailing slash. The regular TDWG website release publishes this change whenever the branch is approved for publication.
2. After publishing, create a test subfolder directly inside the intake folder. Open its TDWG invitation link as described below. Download the blank payment form, upload a sample file, and confirm the sample appears in the test subfolder. Use sample files until both steps work.

The Cloud Run URL goes in the site configuration. Recipients use the TDWG invitation link. The API hostname is visible in browser network tools.

## Issue and revoke invitations

Create a subfolder directly inside the intake folder configured in Cloud Run. Open the subfolder in Drive and copy the ID after `/folders/` in its address. Send the recipient `https://www.tdwg.org/secure-upload/#key=SUBFOLDER_ID` with that ID in place of `SUBFOLDER_ID`. The fragment keeps the ID out of Jekyll's initial request.

Treat the subfolder ID as private. Anyone who knows it can upload through the portal while the subfolder is inside the intake folder and the service can write there. To revoke the link, move the subfolder out of the intake folder. The portal checks the destination again when it receives a file. Sessions last 30 minutes, and a retry from the same open page uses the same Drive file ID.
