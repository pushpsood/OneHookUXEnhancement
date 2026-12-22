"""Provision isolated gamma trusts from the existing Matching stack's vetted route grants."""
import copy
import json
import subprocess
import uuid

GROUP = 'onehook-chatbot-rg'
SOURCE = 'OneHook-MrOneHook-gamma-Role'
ASSIGNMENTS = {
    'api': ['InvokeAiContextRoute', 'InvokeChatMessageCertificateKeysRoute', 'InvokeChatRecommendationsRoute',
            'InvokeStateMatchingStatusRoute', 'InvokeStateMembershipRoute', 'InvokeStateProHandoverConfirmationRoute'],
    'erasure': ['ConsumeUxErasureQueue'],
    'handover': ['ConsumeMrOneHookEntitlementsQueue', 'InvokeStateMembershipRoute', 'InvokeStateProHandoverConfirmationRoute'],
    'renewals': ['InvokeStateMembershipRoute', 'InvokeStateProHandoverConfirmationRoute'],
}


def aws(service, operation, **params):
    result = subprocess.run(['aws', '--region', 'ap-south-1', '--output', 'json', service, operation,
                             '--cli-input-json', json.dumps(params)],
                            text=True, capture_output=True, timeout=60)
    if result.returncode:
        if 'NoSuchEntity' in result.stderr and operation == 'get-role':
            return None
        raise RuntimeError(operation + ' failed')
    return json.loads(result.stdout) if result.stdout else None


def provision():
    if aws('sts', 'get-caller-identity')['Account'] != '627367419734':
        raise RuntimeError('Expected gamma AWS account')
    original = aws('iam', 'get-role', RoleName=SOURCE)['Role']
    policy, = aws('iam', 'list-role-policies', RoleName=SOURCE)['PolicyNames']
    statements = aws('iam', 'get-role-policy', RoleName=SOURCE, PolicyName=policy)['PolicyDocument']['Statement']
    grants = {s['Sid']: s for s in statements}
    for role, allowed in ASSIGNMENTS.items():
        name = 'OneHook-MrOneHook-gamma-' + role
        identity = json.loads(subprocess.check_output(['az','identity','show','-g',GROUP,'-n','mr-gamma-'+role,'-o','json']))
        trust = copy.deepcopy(original['AssumeRolePolicyDocument'])
        statement, = trust['Statement']
        issuer = 'sts.windows.net/' + str(uuid.UUID(identity['tenantId'])) + '/'
        conditions = statement['Condition']['StringEquals']
        if statement['Action'] != 'sts:AssumeRoleWithWebIdentity' or set(conditions) != {issuer+':sub',issuer+':aud'}:
            raise RuntimeError('Unexpected OIDC trust')
        conditions[issuer+':sub'] = str(uuid.UUID(identity['principalId']))
        restricted = [grants[key] for key in allowed]
        for grant in restricted:
            if grant['Effect'] != 'Allow' or ':ap-south-1:627367419734:' not in grant['Resource']:
                raise RuntimeError('Unexpected scope')
            if grant['Sid'].startswith('Consume'):
                if not set(grant['Action']) <= {'sqs:ChangeMessageVisibility','sqs:DeleteMessage','sqs:ReceiveMessage','sqs:GetQueueAttributes'}:
                    raise RuntimeError('Unexpected SQS permissions')
            elif grant['Action'] != 'execute-api:Invoke':
                raise RuntimeError('Unexpected route permissions')
        existing = aws('iam','get-role',RoleName=name)
        if not existing:
            aws('iam','create-role',RoleName=name,AssumeRolePolicyDocument=json.dumps(trust),
                Tags=[{'Key':'stage','Value':'gamma'}, {'Key':'owner','Value':'mr-onehook-compute'}])
        elif existing['Role']['AssumeRolePolicyDocument'] != trust:
            raise RuntimeError('Unexpected existing trust. Reconcile before rotation.')
        aws('iam','put-role-policy',RoleName=name,PolicyName='GammaWorkload',
            PolicyDocument=json.dumps({'Version':'2012-10-17','Statement':restricted}))
        print(role, len(restricted), 'scoped grants')


if __name__ == '__main__':
    provision()
