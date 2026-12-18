# Called on a saved plan. Never print that plan, it contains sensitive output values.
.planned_values.outputs as $out |
($out.stage.value == $stage) and
(if $stage == "gamma" then
  $out.chatbot_url.value == "https://chatbot.gamma.onehook.club" and
  ($out.app_service_name.value == null or $out.app_service_name.value == $app) and
  all(.resource_changes[]? | select(.address | test("^azurerm_(linux_web_app\\.app|service_plan\\.asp)(\\[0\\])?$"));
      all(.change.actions[]; . != "create"))
elif $stage == "prod" then
  $out.app_service_name.value == $app
else false end) and
all(.resource_changes[]?.change.actions[]; . != "delete" and . != "forget")
