variable "stage" {
  description = "Deployment stage (gamma | prod). Selects naming and the per-stage state key via stages/<stage>.*"
  type        = string
  default     = "gamma"

  validation {
    condition     = contains(["gamma", "prod"], var.stage)
    error_message = "stage must be 'gamma' or 'prod'."
  }
}

variable "custom_domain" {
  description = "User-facing hostname for this stage, following the platform convention: chatbot.gamma.onehook.club (gamma) / chatbot.onehook.club (prod). Empty disables the binding."
  type        = string
  default     = ""
}

variable "custom_domain_enabled" {
  description = "Bind custom_domain + issue its managed certificate. Keep false until the Route53 CNAME and asuid TXT records resolve publicly."
  type        = bool
  default     = false
}

variable "deployer_principal_id" {
  description = "Object id of the existing principal granted blob access to the context storage. Empty = whoever runs terraform."
  type        = string
  default     = ""
}

variable "location" {
  description = "The Azure Region in which all resources in this example should be created."
  type        = string
  default     = "southindia"
}

variable "resource_group_name" {
  description = "The name of the resource group"
  type        = string
  default     = "onehook-chatbot-rg"
}

variable "app_service_plan_name" {
  description = "The name of the app service plan"
  type        = string
  default     = "onehook-chatbot-asp"
}

variable "app_service_sku_name" {
  description = "App Service plan size. B1 (1 core, 1.75 GB) is enough for chat; video attachments run ffmpeg next to the API, so raise it (for example B2) only if CPU or memory alarms show it is needed."
  type        = string
  default     = "B1"

  validation {
    condition     = contains(["B1", "B2", "B3", "S1", "S2", "S3", "P0v3", "P1v3", "P2v3", "P3v3"], var.app_service_sku_name)
    error_message = "app_service_sku_name must be a Linux App Service plan size: B1, B2, B3, S1, S2, S3, P0v3, P1v3, P2v3 or P3v3."
  }
}

variable "app_service_name" {
  description = "The name of the app service"
  type        = string
  default     = "onehook-chatbot-api"
}

variable "openai_name" {
  description = "The name of the Azure OpenAI service"
  type        = string
  default     = "onehook-openai-svc"
}

variable "openai_deployment_name" {
  description = "The name of the Azure OpenAI model deployment"
  type        = string
  default     = "gpt-4o"
}

variable "openai_model_name" {
  description = "The Azure OpenAI model to deploy (e.g. gpt-4o, gpt-4o-mini)"
  type        = string
  default     = "gpt-4o"
}

variable "openai_model_version" {
  description = "The version of the model to deploy. Check availability in your region at https://learn.microsoft.com/azure/ai-services/openai/concepts/models"
  type        = string
  default     = "2024-11-20"
}


variable "storage_account_name" {
  description = "The name of the Storage Account"
  type        = string
  default     = "onehookstorage"
}

variable "storage_container_name" {
  description = "The name of the Blob Storage Container for context"
  type        = string
  default     = "codecontext"
}

variable "session_storage_container_name" {
  description = "Private Blob container for tier-gated Mr OneHook AI sessions"
  type        = string
  default     = "aisessions"
}

variable "contextual_ai_enabled" {
  description = "Enable authenticated contextual routes after all integration values are configured"
  type        = bool
  default     = true
}

variable "auth_issuer" {
  description = "Exact issuer expected in OneHook user access tokens"
  type        = string
  default     = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6"
}

variable "auth_audience" {
  description = "Exact audience expected by the authenticated member API"
  type        = string
  default     = "4h10ahqrnoqt7755cofj2dq9eo"
}

variable "cors_allowed_origins" {
  description = "Exact browser origins allowed to call the API when contextual AI is enabled"
  type        = list(string)
  default     = ["https://onehook.club", "https://www.onehook.club", "https://gamma.onehook.club"]
}

variable "auth_jwks_uri" {
  description = "HTTPS JWKS endpoint for validating OneHook access tokens"
  type        = string
  default     = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6/.well-known/jwks.json"
}

variable "onehook_data_api_url" {
  description = "Base URL of the authoritative OneHook AI-visible match projection API. For SigV4 (AWS_IAM) auth this MUST be the API Gateway execute-api invoke URL, not the CloudFront ingress — SigV4 signs the Host header, and the ingress rewrites Host to the origin, so signing against the ingress host would 403."
  type        = string
  default     = "https://n74oye7v0i.execute-api.ap-south-1.amazonaws.com/prod"
}

variable "onehook_matching_api_url" {
  description = "OneHook Matching execute-api invoke URL including stage (e.g. https://abc.execute-api.ap-south-1.amazonaws.com/gamma). Mr OneHook records a member's \"find me ...\" suggestion with a SigV4-signed POST {url}/matching/internal/users/{userId}/suggestions using its federated AWS role. Must be the execute-api host, not the CloudFront ingress (SigV4 signs Host). Empty disables recording."
  type        = string
  default     = ""
}

variable "onehook_chat_api_url" {
  description = "OneHook Chat execute-api invoke URL including stage (e.g. https://abc.execute-api.ap-south-1.amazonaws.com/gamma). Mr OneHook fetches the message-certificate verifying keys (JWKS) with a SigV4-signed GET {url}/chat/message-certificates/keys using its federated AWS role, caches them for 10 minutes and refetches once for an unknown kid. Must be the execute-api host, not the CloudFront ingress (SigV4 signs Host). Ignored when message_certificate_jwks is set. With both empty, requests that carry message certificates get 503."
  type        = string
  default     = ""
}

variable "message_certificate_jwks" {
  description = "Optional pinned message-certificate verifying keys: the Chat service's JWKS as JSON ({\"keys\":[{\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":...,\"y\":...,\"kid\":...,\"alg\":\"ES256\"}]}). Public keys only, not a secret. When set it is used instead of fetching from onehook_chat_api_url (and a Chat key rotation needs a new apply)."
  type        = string
  default     = ""

  validation {
    condition     = var.message_certificate_jwks == "" || can(jsondecode(var.message_certificate_jwks).keys)
    error_message = "message_certificate_jwks must be empty or a JWKS JSON object with a keys list."
  }
}

variable "onehook_data_api_aws_region" {
  description = "AWS region of the data API's API Gateway, used to SigV4-sign requests to the AWS_IAM route"
  type        = string
  default     = "ap-south-1"
}

variable "onehook_data_api_aws_role_arn" {
  description = "ARN of OneHook-MrOneHook-<stage>-Role (OneHookBackend Matching stack output MrOneHookRoleArn). The App Service managed identity assumes it via STS web-identity to call the AI-context, matching-status and internal suggestion routes and to poll the UxErasure queue. Empty disables the cross-cloud exchange."
  type        = string
  default     = ""
}

variable "ux_erasure_queue_url" {
  description = "URL of the SQS queue OneHook-Matching-<stage>-UxErasure (OneHookBackend Matching stack output UxErasureQueueUrl). Mr OneHook long-polls it for UserDeleted and erases the member's AI sessions and quota ledger. The role has no sqs:GetQueueUrl, so the URL is configured directly. Empty disables the erasure worker."
  type        = string
  default     = ""

  validation {
    condition     = var.ux_erasure_queue_url == "" || can(regex("^https://sqs\\.[a-z0-9-]+\\.amazonaws\\.com/[0-9]{12}/OneHook-Matching-[a-z0-9]+-UxErasure$", var.ux_erasure_queue_url))
    error_message = "ux_erasure_queue_url must be empty or https://sqs.<region>.amazonaws.com/<account>/OneHook-Matching-<stage>-UxErasure."
  }
}

variable "aws_federation_enabled" {
  description = "Use the Entra application identifier URI trusted by the AWS role."
  type        = bool
  default     = false
}

variable "aws_web_identity_audience" {
  description = "Public identifier_uri output of the separately managed infra/identity root."
  type        = string
  default     = ""

  validation {
    condition = var.aws_federation_enabled ? can(regex(
      "^api://[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
      var.aws_web_identity_audience
    )) : var.aws_web_identity_audience == ""
    error_message = "Provide a stage-specific api://<application-id> only when AWS federation is enabled."
  }
}

variable "ephemeral_context_max_messages" {
  description = "Maximum Chat-certified match messages accepted per member request, across its certificates (at most 30, message-franking.md)"
  type        = number
  default     = 30

  validation {
    condition     = var.ephemeral_context_max_messages >= 1 && var.ephemeral_context_max_messages <= 30
    error_message = "ephemeral_context_max_messages must be between 1 and 30."
  }
}

variable "ephemeral_context_max_characters" {
  description = "Maximum total characters across app-selected ephemeral excerpts"
  type        = number
  default     = 12000

  validation {
    condition     = var.ephemeral_context_max_characters >= 500 && var.ephemeral_context_max_characters <= 50000
    error_message = "ephemeral_context_max_characters must be between 500 and 50000."
  }
}

variable "context_request_max_messages" {
  description = "Maximum messages Mr OneHook may request the app to search locally on retry"
  type        = number
  default     = 8

  validation {
    condition     = var.context_request_max_messages >= 1 && var.context_request_max_messages <= 20
    error_message = "context_request_max_messages must be between 1 and 20."
  }
}

variable "chat_session_storage_enabled" {
  description = "Enable saved Mr OneHook chat sessions (every signed-in member, limited per plan by chat_session_plan_policies). Requires the private aisessions blob container + the App Service identity's Storage Blob Data Contributor role on it (provisioned in main.tf)."
  type        = bool
  default     = true
}

variable "auth_tier_claim" {
  description = "Verified Cognito token claim containing the membership tier (Must / Super / Infinity); use cognito:groups to resolve against groups"
  type        = string
  default     = "custom:subscriptionTier"
}

variable "chat_session_max_retention_days" {
  description = "Infrastructure hard cap for private Mr OneHook chat-session retention"
  type        = number
  default     = 90

  validation {
    condition     = var.chat_session_max_retention_days >= 1 && var.chat_session_max_retention_days <= 365
    error_message = "chat_session_max_retention_days must be between 1 and 365."
  }
}

variable "chat_session_plan_policies" {
  description = "Saved Mr OneHook chat sessions per plan (free = Must and Super, pro = Mr OneHook Pro or a membership that includes it). A new session at the cap replaces the least recently active one."
  type = map(object({
    enabled        = bool
    max_sessions   = number
    max_messages   = number
    retention_days = number
  }))
  default = {
    # Free: one saved session; starting a new one replaces it. max_messages is how many recent turns a
    # session keeps (and sends to the model), not a sending limit (Free sends 10 messages per UTC day).
    free = {
      enabled        = true
      max_sessions   = 1
      max_messages   = 50
      retention_days = 30
    }
    # Pro: three saved sessions; a 4th replaces the least recently active one. Unlimited messages.
    pro = {
      enabled        = true
      max_sessions   = 3
      max_messages   = 50
      retention_days = 30
    }
  }

  validation {
    condition = alltrue([
      for plan, policy in var.chat_session_plan_policies :
      contains(["free", "pro"], lower(plan)) &&
      policy.max_sessions >= 1 && policy.max_sessions <= 100 &&
      policy.max_messages >= 2 && policy.max_messages <= 200 &&
      policy.retention_days >= 1 && policy.retention_days <= var.chat_session_max_retention_days
    ])
    error_message = "Plans are free and pro, with session limits within the backend safety bounds."
  }
}

# ── Mr OneHook Pro ─────────────────────────────────────────────────────────────

variable "mr_onehook_pro_enabled" {
  description = "Mr OneHook Pro purchase routes (/api/member/mr-onehook-pro). Plans apply regardless: a membership tier that includes Pro (Infinity, from the shared tier catalog in onehook-api-client) is Pro."
  type        = bool
  default     = false
}

variable "mr_onehook_pro_prices" {
  description = "Mr OneHook Pro prices in paise (INR minor unit)."
  type = object({
    monthly = number
    yearly  = number
  })
  default = {
    monthly = 79900  # Rs 799 / month
    yearly  = 599900 # Rs 5,999 / year (37% off 12 x Rs 799)
  }
}

variable "mr_onehook_pro_payment_provider" {
  description = "Pro payment rail: none (purchases answer 503 PAYMENTS_NOT_CONFIGURED) or fake (moves no money; refused in prod)."
  type        = string
  default     = "none"

  validation {
    condition     = contains(["none", "fake"], var.mr_onehook_pro_payment_provider)
    error_message = "mr_onehook_pro_payment_provider must be none or fake."
  }

  validation {
    condition     = !(var.stage == "prod" && var.mr_onehook_pro_payment_provider == "fake")
    error_message = "The fake payment provider must never run in prod."
  }
}

variable "mr_onehook_entitlement_queue_url" {
  description = "SQS queue with the membership's Pro handover events (OneHook-Matching-<stage>-MrOneHookEntitlements, OneHookBackend). Empty keeps the handover worker off."
  type        = string
  default     = ""
}

# ── Chat attachments ──────────────────────────────────────────────────────────

variable "chat_attachments_enabled" {
  description = "Mr OneHook Pro attachments (images, documents, text, audio and video; 5 MiB each). Signed-in chats only; never the public chat."
  type        = bool
  default     = false
}

variable "attachment_monthly_budget_minor" {
  description = "Monthly file-processing allowance per member in paise of Azure cost, by why the member is on Pro. Kept below the plan's net price (Rs 799 is Rs 677 after GST)."
  type = object({
    subscription = number
    membership   = number
  })
  default = {
    subscription = 40000 # Rs 400
    membership   = 40000
  }
}

variable "document_intelligence_enabled" {
  description = "Create an Azure AI Document Intelligence account to read PDF and Office attachments (prebuilt-read). HEIC photos are converted to JPEG on the server and do not need it."
  type        = bool
  default     = false
}

variable "document_intelligence_name" {
  description = "Document Intelligence account name prefix (a random suffix is added; it is also the custom subdomain Entra auth needs)."
  type        = string
  default     = "onehook-docintel"
}

variable "document_intelligence_location" {
  description = "Region of the Document Intelligence account. Document Intelligence (kind FormRecognizer) is not offered in southindia, so it runs in Central India: documents stay in India and the app reaches it over its regional endpoint."
  type        = string
  default     = "centralindia"
}

variable "openai_transcription_deployment" {
  description = "Speech-to-text deployment on the OpenAI account for audio and video attachments. null leaves audio and video off. The backend calls /audio/transcriptions, so use a speech-to-text model (gpt-4o-transcribe, gpt-4o-mini-transcribe, whisper). Check the model, version, SKU and quota for the region first: az cognitiveservices model list / usage list --location <region>."
  type = object({
    name          = string
    model_name    = string
    model_version = string
    sku_name      = string
    capacity      = number
  })
  default = null
}

variable "retain_gamma_app_service" {
  description = "Retain an existing gamma App Service as a rollback target. Never provision it for a new gamma environment."
  type        = bool
  default     = false
}
