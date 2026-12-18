"""Exercise the real Terraform plan filter without credentials or a state file."""
import json
from pathlib import Path
import subprocess
import unittest

APP = 'onehook-chatbot-api'
HOST = 'https://chatbot.gamma.onehook.club'


def allowed(stage='gamma', name=None, host=HOST, address='azurerm_linux_web_app.app[0]', actions=('no-op',)):
    outputs = {'chatbot_url': {'value': host}, 'stage': {'value': stage}}
    if name:
        outputs['app_service_name'] = {'value': name}
    plan = {'planned_values': {'outputs': outputs},
            'resource_changes': [{'address': address, 'change': {'actions': actions}}]}
    result = subprocess.run(['jq', '-e', '--arg', 'stage', stage, '--arg', 'app',
                             APP if stage == 'gamma' else APP + '-prod',
                             '-f', str(Path(__file__).with_name('safe-release.jq'))],
                            input=json.dumps(plan), text=True, stdout=subprocess.PIPE, check=False)
    if result.returncode not in (0, 1):
        raise RuntimeError('Plan filter error')
    return result.returncode == 0


class ReleaseTest(unittest.TestCase):
    def test_gamma_during_and_after_handoff(self):
        self.assertTrue(allowed(name=APP, actions=['update']))
        self.assertTrue(allowed(address='azurerm_service_plan.feedback[0]', actions=['create']))
        self.assertFalse(allowed(host='https://chatbot.onehook.club'))
        self.assertFalse(allowed(name=APP + '-prod'))

    def test_no_b1_recreation(self):
        for resource in ('azurerm_linux_web_app.app', 'azurerm_service_plan.asp'):
            for index in ('', '[0]'):
                self.assertFalse(allowed(name=APP, address=resource + index, actions=['create']))

    def test_other_stages_and_destructive_actions(self):
        self.assertFalse(allowed(stage='prod'))
        self.assertTrue(allowed(stage='prod', name=APP + '-prod'))
        for actions in (['delete'], ['create', 'delete'], ['forget']):
            self.assertFalse(allowed(address='azurerm_storage_account.storage', actions=actions))


if __name__ == '__main__':
    unittest.main()
