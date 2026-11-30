# Mr OneHook chatbot - prod. Fully isolated from gamma: own resource group, plan, app, OpenAI,
# storage, and Terraform state (stages/prod.backend.hcl).
stage = "prod"

resource_group_name   = "onehook-chatbot-prod-rg"
app_service_plan_name = "onehook-chatbot-prod-asp"
app_service_name      = "onehook-chatbot-api-prod"
openai_name           = "onehook-openai-prod-svc"
storage_account_name  = "onehookprod"

# User-facing hostname, matching api.onehook.club / graphql.api.onehook.club.
custom_domain         = "chatbot.onehook.club"
custom_domain_enabled = true

deployer_principal_id = "a5166148-039b-4379-9b64-82c957e4b93a"

cors_allowed_origins = ["https://onehook.club", "https://www.onehook.club"]

# The prod AWS backend (Cognito pool, AI-context API, cross-cloud IAM role) is NOT deployed yet.
# Contextual (member) routes stay OFF and trust nothing until it is: the service still serves
# /health and the public product chat, and clients report member features as "not configured".
# Never point prod at the gamma Cognito pool. Fill these from the OneHook-*-prod stack outputs and
# set contextual_ai_enabled = true once prod is live.
contextual_ai_enabled        = false
chat_session_storage_enabled = false
auth_issuer                  = ""
auth_audience                = ""
auth_jwks_uri                = ""
onehook_data_api_url         = ""
# Set to OneHook-MrOneHook-prod-Role once prod is in OneHookBackend infra/config/mr-onehook.ts.
onehook_data_api_aws_role_arn = ""
aws_federation_enabled        = false

# Empty until prod Matching is deployed and the prod AI-context role may invoke its suggestion route.
onehook_matching_api_url = ""

# Message certificates (message franking): Mr OneHook verifies Chat-certified messages with the Chat
# service's JWKS. PLACEHOLDER: empty until the Chat GetMessageCertificateKeys route is deployed and the
# OneHook-MrOneHook-<stage>-Role may invoke it; then set the Chat execute-api invoke URL with stage. Until
# one of these is set, requests that carry message certificates (match messages, match-chat files) get 503.
onehook_chat_api_url     = ""
message_certificate_jwks = ""

# PLACEHOLDER: empty keeps the account-erasure worker off. The prod queue exists only once prod is in
# OneHookBackend infra/config/mr-onehook.ts; then set this to the prod Matching stack output
# UxErasureQueueUrl (https://sqs.<region>.amazonaws.com/<prod account>/OneHook-Matching-prod-UxErasure), together
# with onehook_data_api_aws_role_arn above.
ux_erasure_queue_url = ""

# Mr OneHook Pro stays off in prod until the member routes are live and a real payment rail exists.
# The fake provider is refused for prod (variable validation and backend config).
mr_onehook_pro_enabled          = false
mr_onehook_pro_payment_provider = "none"
chat_attachments_enabled        = false
# When attachments are turned on for prod: document_intelligence_enabled = true (the account goes to
# document_intelligence_location, centralindia) and set openai_transcription_deployment as in gamma.tfvars
# (gpt-4o-transcribe 2025-03-20 GlobalStandard; the southindia quota of 400 is shared with gamma).
