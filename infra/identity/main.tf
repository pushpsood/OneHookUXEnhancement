# The AWS audience is a directory resource. Keep its lifecycle independent
# of App Service releases so a CI identity needs no directory-wide access.
terraform {
  required_version = ">= 1.9"
  required_providers {
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.0"
    }
  }
  backend "azurerm" {
    resource_group_name  = "onehook-tfstate-rg"
    storage_account_name = "onehooktfstate4x"
    container_name       = "tfstate"
  }
}

provider "azuread" {}

variable "display_name" {
  type = string
}

variable "existing_object_id" {
  type    = string
  default = ""
}

variable "existing_identifier_uri" {
  type    = string
  default = ""
}

resource "azuread_application_registration" "aws_audience" {
  display_name                   = var.display_name
  requested_access_token_version = 1

  lifecycle {
    prevent_destroy = true
  }
}

resource "azuread_application_identifier_uri" "aws_audience" {
  application_id = azuread_application_registration.aws_audience.id
  identifier_uri = "api://${azuread_application_registration.aws_audience.client_id}"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  for_each = var.existing_object_id == "" ? toset([]) : toset(["adopt"])
  to       = azuread_application_registration.aws_audience
  id       = "/applications/${var.existing_object_id}"
}

import {
  for_each = var.existing_identifier_uri == "" ? toset([]) : toset(["adopt"])
  to       = azuread_application_identifier_uri.aws_audience
  id       = "/applications/${var.existing_object_id}/identifierUris/${base64encode(var.existing_identifier_uri)}"
}

output "identifier_uri" {
  value = azuread_application_identifier_uri.aws_audience.identifier_uri
}
