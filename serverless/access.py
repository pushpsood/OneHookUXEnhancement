"""Operator-only gamma bootstrap. Read-only verification by default, no App Service dependency."""
import argparse
import json
import subprocess
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID, NAMESPACE_URL, uuid5

GROUP = 'onehook-chatbot-rg'
ROLES = ('api', 'media', 'erasure', 'handover', 'renewals')
STORAGE = 'Microsoft.Storage/storageAccounts/onehookstorageag8rob/'
QUEUE = STORAGE + 'queueServices/default/queues/mr-media-gamma'
SENDER = 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'
# Scope relative to gamma, definition, identities. No resource group or account-wide data grants.
RULES = (
    ('Microsoft.ContainerRegistry/registries/ohgcomputeag8rob', '7f951dda-4ed3-4680-a7ca-43fe172d538d', ROLES),
    ('Microsoft.Insights/dataCollectionRules/mr-onehook-trace-gamma', '3913510d-42f4-4e42-8a64-420c390055eb', ROLES),
    (STORAGE + 'blobServices/default/containers/codecontext', '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1', ('api',)),
    (STORAGE + 'blobServices/default/containers/aisessions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe', ('api', 'media', 'erasure')),
    (STORAGE + 'tableServices/default/tables/chatquota', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3', ('api', 'erasure')),
    (STORAGE + 'tableServices/default/tables/mronehookpro', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3', ROLES),
    ('Microsoft.CognitiveServices/accounts/onehook-openai-svc', '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd', ('api', 'media')),
    ('Microsoft.CognitiveServices/accounts/onehook-docintel-ag8rob', 'a97b65f3-24c7-4388-baec-2e87135dc908', ('api', 'media')),
    ('Microsoft.Storage/storageAccounts/ohgfeedbackag8rob/queueServices/default/queues/mr-feedback', SENDER, ('api',)),
    (QUEUE, SENDER, ('api',)),
    (QUEUE, '974c5e8b-45b9-4653-ba55-5f855dd0fb88', ('media',)),
    (QUEUE + '-poison', SENDER, ('media',)),
)


def az(*args):
    proc = subprocess.run(['az', *args, '--output', 'json', '--only-show-errors'],
                          capture_output=True, timeout=75)
    if proc.returncode:
        raise RuntimeError('Gamma access check failed for ' + args[0])
    return json.loads(proc.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Create missing assignments')
    apply = parser.parse_args().apply
    sub = str(UUID(az('account', 'show', '--query', 'id')))
    root = f'/subscriptions/{sub}/resourceGroups/{GROUP}/providers/'
    storage = az('storage', 'account', 'show', '-g', GROUP, '-n', 'onehookstorageag8rob', '--query', 'id')
    if storage.lower() != (root + STORAGE.rstrip('/')).lower():
        raise RuntimeError('Wrong gamma storage')
    identities = az('identity', 'list', '-g', GROUP)
    principals = {i['name']: str(UUID(i['principalId'])) for i in identities if i['name'].startswith('mr-gamma-')}

    def ensure(rule):
        resource, role_id, users = rule
        scope = root + resource
        definition = f'/subscriptions/{sub}/providers/Microsoft.Authorization/roleDefinitions/{role_id}'
        path = scope + '/providers/Microsoft.Authorization/roleAssignments'
        existing = az('rest', '--method', 'get', '--url', path + '?api-version=2022-04-01&$filter=atScope()')
        for role in users:
            principal = principals['mr-gamma-' + role]
            def matches(props):
                return (props['scope'].lower() == scope.lower() and props['principalId'] == principal
                        and props['roleDefinitionId'].lower() == definition.lower())
            if any(matches(row['properties']) for row in existing['value']):
                continue
            if not apply or existing.get('nextLink'):
                raise RuntimeError('Cannot verify grant for ' + role + ' on ' + resource)
            key = str(uuid5(NAMESPACE_URL, scope + principal + role_id))
            body = dict(properties=dict(roleDefinitionId=definition, principalId=principal, principalType='ServicePrincipal'))
            saved = az('rest', '--method', 'put', '--url', path + '/' + key + '?api-version=2022-04-01',
                       '--body', json.dumps(body))
            if not matches(saved['properties']):
                raise RuntimeError('Unexpected grant for ' + role)
        return len(users)

    with ThreadPoolExecutor(3) as pool:
        print('Verified gamma assignments', sum(pool.map(ensure, RULES)))


if __name__ == '__main__':
    main()
