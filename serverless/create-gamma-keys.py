"""Run once, serially, after provisioning the Gamma vault. Never replace an existing key."""
import base64
import json
import secrets
import subprocess
import urllib.request

def az(*args):
    return subprocess.check_output(['az', *args, '-o', 'tsv'], text=True).strip()

sub = az('account', 'show', '--query', 'id')
token = az('account', 'get-access-token', '--query', 'accessToken')
endpoint = ('https://management.azure.com/subscriptions/' + sub +
            '/resourceGroups/onehook-chatbot-rg/providers/Microsoft.KeyVault/vaults/mr-gamma-chat-ag8rob/secrets')

def call(path='', data=None):
    request = urllib.request.Request(endpoint + path + '?api-version=2023-07-01', data, {
        'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token
    }, method='PUT' if data else 'GET')
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)

listed = call()
if listed.get('nextLink'):
    raise RuntimeError('Refusing partial vault inventory')
for name in ('member-state-v1', 'member-files-v1'):
    if name in {r['name'].split('/')[-1] for r in listed['value']}:
        continue
    if not call('/' + name, json.dumps({'properties': {
        'value': base64.b64encode(secrets.token_bytes(32)).decode(),
        'contentType': 'application/octet-stream', 'attributes': {'enabled': True}
    }}).encode())['properties']['attributes']['enabled']:
        raise RuntimeError('Gamma key unavailable')
print('Gamma keys ready')
