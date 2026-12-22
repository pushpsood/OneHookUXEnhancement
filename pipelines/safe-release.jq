# Called on a saved plan. Never print that plan, it contains sensitive output values.
.planned_values.outputs as $out |
($out.stage.value == $stage) and
(if $stage == "gamma" then
  # An account-wide, container-wide or nested retention rule may erase open
  # evidence. Inspect the effective plan, including no-op resources.
  all(.resource_changes[]? | select(.address == "azurerm_storage_management_policy.session_retention");
      (.change.after.rule | type == "array") and
      all(.change.after.rule[] | select(.enabled != false);
          ([.filters[]?.prefix_match[]?] | length > 0) and
          all(.filters[]?.prefix_match[]?;
              . as $prefix | ($prefix | type == "string") and
              (("aisessions/feedback/" | startswith($prefix)) or ($prefix | startswith("aisessions/feedback/")) | not)))) and
  $out.chatbot_url.value == "https://chatbot.gamma.onehook.club" and
  ($out.app_service_name.value == null or $out.app_service_name.value == $app) and
  all(.resource_changes[]? | select(.address | test("^azurerm_(linux_web_app\\.app|service_plan\\.asp)(\\[0\\])?$"));
      all(.change.actions[]; . != "create"))
elif $stage == "prod" then
  $out.app_service_name.value == $app
else false end) and
all(.resource_changes[]?.change.actions[]; . != "delete" and . != "forget")
