#!/usr/bin/env bash
set -euo pipefail
version=1.15.8
sha=d25ce7b6902013ad905db3d2eab0be4cd905887fe88b81a6171b8d5503c31f3d
dir=$(mktemp -d)
cd "$dir"
curl --fail --silent --show-error --location --retry 3 \
  "https://releases.hashicorp.com/terraform/$version/terraform_${version}_linux_amd64.zip" -o terraform.zip
echo "$sha  terraform.zip" | sha256sum -c -
unzip -q terraform.zip terraform
sudo install -m 0755 terraform /usr/local/bin/terraform
terraform version
