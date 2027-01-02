# Installing Enterprise Cloud Factory on SAP BTP

This guide installs ECF in a Cloud Foundry space of an SAP BTP subaccount, with ARC-1 beside it
for the SAP systems. It is written for the person who operates the installation. Working on ECF
itself, on a developer machine, is described in [Working on ECF](development.md).

> **How far this guide is tried.** ECF was installed this way once, on 2026-12-23: in a Cloud
> Foundry space of the region eu10, with ARC-1 1.11.0 and one on-premise ABAP system behind a
> Cloud Connector. A requirement then ran from Cloud ALM to a transport request in that system,
> and a tested feature was checked. Not tried there: the webhook of step 2, a system that needs
> no Cloud Connector, the environment `ecf-agent` of step 7 (the repository of the trial holds
> the key as a secret of the repository), and an update of a running installation. Expect
> corrections in those places.

## 1. What gets installed

| Part | Where | What it is |
| --- | --- | --- |
| Application router | Cloud Foundry, two instances | The address people open. Signs them in and forwards their calls |
| Backend | Cloud Foundry, two instances | ECF itself. All its state is in the database |
| Database | PostgreSQL on SAP BTP, hyperscaler option | Runs, the audit record, the queue |
| UI | HTML5 application repository | The pages, served through the application router |
| Sign-in and roles | Authorization and Trust Management (XSUAA) | Seven roles: Viewer, RequirementEngineer, Developer, Reviewer, ProcessAdmin, SystemAdmin, Auditor |
| ARC-1, one instance per SAP system | Cloud Foundry, same space | Reads from and deploys to the SAP system. It holds the SAP user; ECF holds only keys for ARC-1 |
| Cloud Connector | In the network of the SAP system | Lets ARC-1 reach an on-premise system |
| Pipelines | The repository of each project, at GitHub | The jobs in which an agent writes code and unit tests run |

ECF talks to four things outside: SAP Cloud ALM, GitHub, the model provider, and ARC-1. Each
connection is a service of the space that you create once and that the deployment binds to the
backend. Nothing secret is in a file of ECF or of this guide.

## 2. Before you start

**In the BTP subaccount**

- Cloud Foundry is enabled, and you are a Space Developer of the space.
- Entitlements for the space's quota:

  | Service | Plan | For |
  | --- | --- | --- |
  | PostgreSQL on SAP BTP, hyperscaler option (`postgresql-db`) | `standard` (or `premium`; a free plan exists for trials). `cf marketplace -e postgresql-db` shows what your subaccount offers | The database |
  | Authorization and Trust Management (`xsuaa`) | `application` | Sign-in and roles |
  | HTML5 Application Repository (`html5-apps-repo`) | `app-host` and `app-runtime` | The UI |
  | Destination (`destination`) and Connectivity (`connectivity`) | `lite` | ARC-1, for a system behind a Cloud Connector |

- Memory: about 3 GB of the quota (backend 2 × 1 GB, application router 2 × 256 MB, ARC-1 512 MB
  per system), and 512 MB more while a deployment brings the database up to date.

**On your machine**

- The Cloud Foundry CLI with the MultiApps plugin (`cf install-plugin multiapps`), the Cloud MTA
  Build Tool (`mbt`), Node.js 24 or 26, git, and `zip`.

**From others**

| What | From whom | Used in |
| --- | --- | --- |
| The service key of an SAP Cloud ALM API instance, with the scopes to read projects, tasks, features and documents and to write tasks and features | The system admin of the Cloud ALM tenant | Step 1 |
| The right to create a GitHub App in the organisation of the repositories | An owner of the GitHub organisation | Step 2 |
| A key for the Claude API, of the organisation and not of a person | Who holds the contract with the model provider | Steps 3 and 7 |
| A technical user in each SAP system, allowed to develop in the packages of the projects | The system admin of the SAP system | Step 4 |
| A Cloud Connector that is connected to the subaccount and reaches the SAP system | Who operates the network of the SAP system | Step 4 |

## 3. Step 1: the connection to Cloud ALM

Create a service that holds the service key of the Cloud ALM API. `tenant` is the first part of
the address of your Cloud ALM, `region` the part after it (for example `eu10`).

    cf create-user-provided-service ecf-cloud-alm -p '{
      "tenant": "<tenant>", "region": "<region>",
      "clientId": "<clientid of the service key>",
      "clientSecret": "<clientsecret of the service key>"
    }'

The command line keeps what you type in its history. To avoid that, put the JSON into a file
outside every repository and pass `-p /path/to/file.json`; delete the file afterwards.

## 4. Step 2: the GitHub App

1. In the GitHub organisation, create a GitHub App (Settings, Developer settings, GitHub Apps).
   Repository permissions: **Contents**, **Pull requests**, **Checks**, **Commit statuses** and
   **Actions**: read and write. **Administration** and **Metadata**: read only. No permission
   for workflows. No account permissions.
2. Webhook: active, with the address `https://<address of ECF>/webhooks/github` (you learn the
   address in step 5; you can set it afterwards) and a secret you generate, for example with
   `openssl rand -hex 32`. Events: pull request and pull request review. Without a webhook ECF
   still works: it reads the pull requests its runs wait for once a minute.
3. Generate a private key for the App and download it.
4. Install the App in the organisation, for the repositories of the projects only.
5. Create the service. `appId` is the App id or the client id; the key goes in with its line
   breaks as `\n`:

       cf create-user-provided-service ecf-github -p /path/to/github.json

   with the file

       { "appId": "<id>", "privateKey": "-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----\n",
         "webhookSecret": "<secret>" }

## 5. Step 3: the model key

    cf create-user-provided-service ecf-model -p '{ "apiKey": "<key>", "workspaceId": "<id>" }'

This key pays for the agents that run in the backend: the requirement review, the design, the
code review. The agent that writes code runs in a job at GitHub and takes its key from a secret
of the repository (step 7). Without the service the backend starts, and a template with such a
step cannot be activated.

`workspaceId` is needed for a key that is scoped to the organisation and not to one workspace:
the model provider then refuses every request that names no workspace. The id (`wrkspc_...`) is
in the column "ID" of the page "Workspaces" of the Claude Console. Leave it out for a key of one
workspace. A key that is there and cannot be used does not stop the start of the backend: the
page "Administration" shows the model as "Not usable" with what the provider said, and the log
says so at the start.

## 6. Step 4: ARC-1 for each SAP system

ECF never talks to an SAP system itself. It calls ARC-1, an open-source server
(<https://github.com/arc-mcp/arc-1>), which holds the SAP user and the limits of what may be
done. Install one ARC-1 per SAP system, in the same space, at the version ECF was tested with:
**1.11.0**. ARC-1 has its own guide for BTP (`docs_page/btp-cloud-foundry-deployment.md` in its
repository); this step says what ECF needs of it.

1. **Cloud Connector.** Connect it to the subaccount, map the SAP system to a virtual host, and
   expose the path `/sap/bc/adt` with all sub-paths. Nothing else is needed. The region the
   Cloud Connector asks for is that of the subaccount without a number, for example
   `cf.eu10.hana.ondemand.com`, also where the API endpoint of Cloud Foundry has one
   (`api.cf.eu10-005.hana.ondemand.com`); with the number the sign-in fails.
2. **Destination.** In the subaccount, create a destination to the virtual host, with
   `ProxyType: OnPremise`, basic authentication and the technical user of the system. ARC-1's
   example `examples/btp/single-basic/basic.destination.json` shows the fields. The cockpit
   imports a destination only from a file that ends in `.json` or `.properties`. "Check
   Connection" in the cockpit then says whether the system is reached through the Cloud
   Connector.
3. **Deploy ARC-1.** In a checkout of ARC-1 at the tag `v1.11.0`, copy
   `examples/btp/single-basic/profile.mtaext` to `mta-overrides.mtaext` and set in it:

   | Property | Value | Why |
   | --- | --- | --- |
   | `SAP_BTP_DESTINATION` | The name of the destination | Which system this ARC-1 serves |
   | `SAP_ALLOW_WRITES` | `"true"` | ECF deploys through this ARC-1. Leave `"false"` for a system ECF only reads |
   | `SAP_ALLOW_TRANSPORT_WRITES` | `"true"` | ECF creates the transport request of a work item |
   | `SAP_ALLOWED_PACKAGES` | The packages of the projects, for example `ZPROJECT/**` | The limit of what ECF can change, kept outside ECF |
   | `SAP_DENY_ACTIONS` | `""` | ECF runs the ATC and the unit tests of the system |

   Leave data preview, free SQL and git writes switched off. Then build and deploy as ARC-1's
   guide says, with a namespace per system so that two systems can live in one space:

       npm ci && mbt build
       cf deploy mta_archives/arc1-mcp_1.11.0.mtar -e mta-overrides.mtaext --namespace <system>

4. **Keys for ECF.** Generate two keys (`openssl rand -base64 32`), one to read and one to
   deploy, and give them to ARC-1 with their profiles. A key with the profile `admin` can do no
   more than the settings of step 3 allow; ARC-1's writing profile for developers is limited to
   local packages and does not fit.

       cf set-env <system>-arc1-mcp-server ARC1_API_KEYS '<read key>:viewer,<deploy key>:admin'
       cf restage <system>-arc1-mcp-server

5. **The service for ECF.** `name` is what people call the system in ECF: capital letters,
   digits and underscores. `role` is `sandbox` or `development`; ECF deploys to a system only
   when it has a deploy key and a role. The address is the route of ARC-1 with `/mcp`.

       cf create-user-provided-service ecf-system-<system> -t ecf-sap-system -p '{
         "name": "<SYSTEM>", "url": "https://<route of ARC-1>/mcp",
         "apiKey": "<read key>", "deployKey": "<deploy key>", "role": "development"
       }'

   A system that is sandbox and development in one, as a test system may be, gets two services
   with two names and the same address.

The route of ARC-1 is public, as every route of the shared domain is: it is protected by the keys.
ARC-1 can also limit the addresses that may call it (`ARC1_ALLOWED_CLIENT_IPS`).

ARC-1 takes 600 requests in a minute from one address unless told otherwise. ECF waits when it
reaches that limit. Where large deployments or several at a time become slow, raise it with
`ARC1_MCP_HTTP_RATE_LIMIT`.

ARC-1's deployment creates role collections of its own ("ARC-1 ..."). ECF does not need them: it
calls ARC-1 with the keys, not as a person.

When a step later says that the SAP system gave ARC-1 no answer, the system is stopped or the
way to it is closed: look at the Cloud Connector first (is it connected to the subaccount, is
the system mapped and reachable), then at the destination.

## 7. Step 5: build and deploy ECF

1. Get ECF at the version you install, and build the archive. The build installs what the UI
   needs, builds the UI and packs it.

       git clone https://github.com/consetto/enterprisecloudfactory.git && cd enterprisecloudfactory
       git checkout <version>
       npm ci && mbt build

2. Copy `deploy/installation.mtaext.example` to a place outside the repository and adapt it: the
   plan of the database, and the host name of the address where the default
   `<org>-<space>-ecf` does not fit or is taken. The settings of ECF, such as a cost limit for
   runs or the intervals of reading, go into `CDS_CONFIG` of the backend in the same file;
   [Settings](setup.md#settings) lists them with their defaults.
3. Deploy. The first time takes about 20 minutes, most of it for the database.

       cf deploy mta_archives/ecf_<version>.mtar -e /path/to/installation.mtaext

   The deployment creates the database, the sign-in service and the UI repository, binds the
   services of steps 1 to 3, brings the database up to date in a task of the backend, and starts
   the backend and the application router. The address of ECF is
   `https://<host name>.<domain of the region>`; `cf apps` shows it as the route of `ecf-router`.
4. Bind the SAP systems of step 4 to the backend, and restart it. Later deployments leave these
   bindings as they are.

       cf bind-service ecf-srv ecf-system-<system>
       cf restart ecf-srv

5. If you set a webhook in step 2, put the address of ECF into it now.

What the deployment sets up, for a look when something fails:

| Application or service | What |
| --- | --- |
| `ecf-srv` | The backend. `cf logs ecf-srv --recent` says at start which connections it found and which it misses |
| `ecf-router` | The application router, with the address people open |
| `ecf-db` | The database |
| `ecf-auth` | Sign-in and roles |
| `ecf-ui-host`, `ecf-ui-runtime` | The UI in the HTML5 application repository |
| task `deploy-database` of `ecf-srv` | Brings the tables up to date. `cf tasks ecf-srv` shows whether it succeeded |

## 8. Step 6: who may do what

The deployment creates one role collection per role, with the space in its name, as
"ECF Viewer (<space>)". Assign them in the BTP cockpit to the people, or map them to groups of
your identity provider. They are in the subaccount (Security, Role Collections), not in the
global account.

| Role collection | For whom |
| --- | --- |
| ECF Viewer | Everyone who may see runs, results and findings |
| ECF Requirement Engineer | Who writes requirements, as a business person or a functional consultant: starts a run for a requirement, steers it while it works on the requirement alone, approves that it is ready for development |
| ECF Developer | Developers and architects: start the stages in which an agent writes a design or code, steer the run from there on, name transport requests and features |
| ECF Reviewer | Who approves in pull requests. Also needs the mapping of the GitHub account in step 7 |
| ECF Process Admin | Who activates process templates |
| ECF System Admin | Who connects projects, repositories and systems, and holds the switch that stops all agents |
| ECF Auditor | Who reads the audit record and has it verified |

A session keeps the roles it began with. A person who gets a role while signed in signs out and
in again: the menu behind their initials, at the top right, has "Sign out".

A person with several tasks gets several collections: in a small team the same person can be
requirement engineer, developer and reviewer. Every collection but the auditor's includes the
viewer. A role says what a person may do; whom Cloud ALM names on a requirement or a feature
says who is asked first.

A role does not say where. A person sees a project in ECF when its team in Cloud ALM names them,
in whatever role there, matched by email address. ECF reads the teams once an hour. A system
admin sees every project, and can grant a project to a person no team names or refuse it to one
a team names (step 7). A person with a role and no project sees empty lists.

## 9. Step 7: the first project

Sign in at the address of ECF as a person with the role collections of the system admin and the
process admin. The home page then shows the tile **Administration**. What follows is done once
per project, on that page.

1. **Look at the connections** at the bottom of the page. Cloud ALM, the git provider, the model
   and each SAP system of step 4 must say "Connected"; the address of ECF must be the one you
   opened. What is missing there was not bound in step 5: `cf logs ecf-srv --recent` says at
   start which connections the backend found.
2. **Connect the Cloud ALM project** with "Connect project". Choose it from the list of the
   projects Cloud ALM shows to ECF, or enter its id, which is in the address of the
   project in Cloud ALM. From now on ECF reads the requirements and features of the project once
   a minute; the column "Reading of Cloud ALM" shows when it last did, or why it could not.
   ECF reads the team of the project at the same moment; the column "Who reaches it" says when.
   The menu at the right, "People", lists who sees the project and why, and is where you grant
   it to somebody who is not in the team, refuse it to somebody who is, or have the team read
   again at once. Until the team is read, only system admins see the project.
3. **Connect the repository**: in the row of the project, the menu at the right, "Repository".
   Choose the repository from those the App of step 2 can reach, and the branch that pull
   requests go to; where a list cannot be read, give the repository as `owner/name` and the
   branch by its name. The branch must
   be protected: a pull request and at least one approval before a merge. The page says what it
   found. For a private repository on GitHub's free plan GitHub refuses the question (403): the
   protection is not part of that plan. ECF then notes that it could not verify the protection,
   and a template can still be activated; such a repository is for a trial only.
4. **Name the SAP systems** of the project in the same menu, "SAP systems": the development
   system and, where the project has one, the sandbox.
5. **Say who the reviewers are at GitHub** with "Add account". ECF counts an approval in a pull
   request only from an account it knows as a person with the role Reviewer. The number of an
   account is shown at `https://api.github.com/users/<login>` as `id`. ECF asks GitHub for the
   account of that number: the App must be installed (step 2), a number GitHub does not have is
   refused, and the login shown afterwards is the one GitHub gave.
6. **Prepare the repository.** On its default branch:
   - the pipelines, the step programs and the lockfiles of their tools, as
     `runner/github/README.md` of ECF says, with the model key as the secret `ANTHROPIC_API_KEY`
     of the environment `ecf-agent`, which only the default branch may use;
   - the manifest `.ecf/manifest.yaml`, which names the package of the repository in the systems
     ([setup](setup.md), "Deployment to the SAP system"), and the file `.abapgit.xml` of
     abapGit: ECF reads both from the branch that pull requests go to, never from a change;
   - optionally the project's own copies of the process templates under `.ecf/templates/`. Without
     them the templates delivered with ECF are used.
7. **Activate a process template** as a process admin: in the row of the project, "Process
   template". Choose the template, for example `abap-feature`, and press "Check". ECF checks the
   template against the installation and says what is missing: a system, a key, a pipeline, the
   protection of the branch. Then "Activate". One template is active per kind of work item:
   deactivate the one for requirements before you activate another.

**A team of one or two.** The delivered templates count an approval in a pull request only from
a reviewer who did not write a commit of it, did not start the run or the stage, and does not
answer for it. Where the same person starts the stages and approves, no approval counts and the
run waits. Such a team copies the template into the repository (`.ecf/templates/<name>/`) and
adds `separation: author` to the approvals in pull requests. Then only the author of the pull
request is left out, which for the pull requests ECF opens is ECF's App.

**The check of a tested feature.** With the template `feature-check` active, ECF checks a
feature when it is set to "Successfully Tested" in Cloud ALM. It finds the transport requests of
the feature in Cloud ALM, and those it created itself when it delivered the feature. A feature
that was built before ECF was there, with a transport request that Cloud ALM does not name, has
none of both: the check then says that it has nothing to check. A developer opens the run,
chooses "Name the transport request", and runs the step again.

## 10. Step 8: check the installation

1. `https://<route of the backend>/ready` answers `{"status":"UP"}`: the backend runs and its
   database is deployed completely.
2. `https://<address of ECF>/` asks you to sign in and then shows the home page.
3. The page "Administration" shows the project with a time of the last reading and no error, and
   every connection as connected. For the model that means more than a key that is there: ECF
   has asked the provider, with a request that costs nothing, whether it takes the key.
4. In Cloud ALM, set a requirement of the project to "Ready for Approval". Within two minutes ECF
   shows a run for it, and a little later the requirement carries the review as a comment.
5. As an auditor, open the tile **Audit record** and press "Verify now": the record is intact, and
   it holds what you did in step 7.

The end-to-end script of ECF (`dev/end-to-end.ts`) acts as the test users of a developer machine
and does not work against this installation.

## 11. Operating it

| Task | How |
| --- | --- |
| Update ECF | Check out the new version, `mbt build`, `cf deploy` as in step 5. The deployment stops the backend briefly, brings the database up to date, and starts it again. Runs in flight go on: they are rows in the database |
| Read the log | `cf logs ecf-srv --recent`. One JSON object per line. A step that failed is a warning there (`a step failed`), with the run, the step and the reason the run shows |
| A person sees an empty page, or is asked to sign in | Their session ended: after 60 minutes without a call, or when the application router was restarted. The page signs in again by itself; "Sign out" in the menu of the person ends a session on purpose |
| Replace a key | `cf update-user-provided-service <service> -p ...`, then `cf restage ecf-srv`. For a key of ARC-1 change it at ARC-1 first, with the old and the new key side by side |
| A key is refused, or ends soon | System admins see it at the bell and on the page "Administration", "Connections of the installation". Runs that need the key are paused, with the reason, and go on by themselves within five minutes after the key was replaced. Only for the key agents use in the pipeline, which ECF never sees, somebody presses "Resume" on the run. To be warned before a key ends, tell ECF the date with the setting `ecf.keys.expires` |
| A person is told that they have no access | They are signed in and have no role collection of ECF (step 6). When the page says that it could not be loaded, the backend did not answer: "Try again", then the log |
| The log says `the queue of this instance carries out no task any more: the instance ends, so that a new one is started` | The queue of that instance stopped for good, which a failure of the database at the wrong moment can do, and the instance ended itself after ten minutes so that the platform starts a new one; the other instance worked on meanwhile. Nothing is to be done. With the setting `ecf.tasks.restartWhenStuck` off, the line ends with `start the instance again`, and somebody has to: `cf restart-app-instance ecf-srv <index>` |
| Stop all agents at once | The page "Administration", "Stop all agents"; "Allow agents again" lifts it. No agent step starts, and the jobs of agents that run in the pipeline are ended at GitHub. While agents are stopped a retry of an agent step is refused; when they are allowed again, ECF starts the steps again that failed for it. Every use is in the audit record |
| Let a run cost more | A step says that the run has reached its cost limit. A process admin opens the run and chooses "Raise the cost limit"; whoever steers the run then runs the step again. The limit comes from the template, or from the setting `ecf.runs.costLimit` (US dollars) for a template that names none |
| See what the backend still has to do | The page "Administration", "Work of the backend": the scheduled tasks and the steps that wait. A message that is parked after ten attempts needs a look; its last failure is shown |
| Look into the audit record | The page "Audit record", for auditors: search, one event in full, export as a file |
| Back up and restore | The backups of the PostgreSQL service. After a restore, have the audit record verified on the page "Audit record": it says where the record ends |
| Add an SAP system | Step 4 for the system, then bind its service and restart the backend (step 5, point 4) |

The backend runs with two instances. One can die or be restarted at any point of a run without
a change in the outcome (architecture, section 7.1); the other takes its work over within two
minutes.

## 12. What this installation does not have yet

- **The Credential Store.** The keys are in user-provided services, encrypted by the platform and
  visible to every Space Developer. The SAP Credential Store, with rotation and a record of who
  read a key, is the next step.
- **Access per project at once.** A change of a team in Cloud ALM reaches ECF within an hour. A
  system admin can refuse a person at once.
- **Email.** ECF notifies in its UI only.
- **A report of the job with its identity.** ECF fetches the result of a job at GitHub and checks
  its digest, its commit and its pinned pipeline; the job does not yet sign in to ECF itself.
- **Blue-green deployment.** Untested with two versions of ECF on one database. Deploy with a
  short stop.

## 13. Calling a service without the UI

Everything in this guide has a page. For a script, or when the UI cannot be reached, a person can
call a service of the backend directly, with a token of their own. Open
`https://<subdomain>.authentication.<region>.hana.ondemand.com/passcode`, sign in, and copy the
passcode. Then, with the client of a service key of `ecf-auth`
(`cf create-service-key ecf-auth installer`, `cf service-key ecf-auth installer`):

    TOKEN=$(curl -s '<url of the key>/oauth/token' -u '<clientid>:<clientsecret>' \
      -d grant_type=password -d passcode=<passcode> | jq -r .access_token)
    call() { curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
      ${2:+-d "$2"} "https://<route of the backend>/odata/v4/$1"; }

    call audit/verify '{}'         # as an auditor: verifies the audit record
    call admin/QueueMessages       # as a system admin: what the backend still has to do

The token carries your roles and is valid for an hour. Delete the service key when you are done:
`cf delete-service-key ecf-auth installer`.
