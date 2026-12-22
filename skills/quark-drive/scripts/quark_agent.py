"""Ordered host predicates from the Quark Skill. Only return the public ID."""
import os
from pathlib import Path


def detect_agent(env=None, cwd=None, runtime=None):
    e = os.environ if env is None else env
    cwd = cwd or os.getcwd()
    lower = cwd.lower()
    dirs = [os.path.normpath(str(p)).replace('\\', '/').lower()
            for p in (cwd, runtime or Path(__file__).parent)]

    def at(marker):
        return any(marker in path for path in dirs)

    def has(keys):
        return any(k in e for k in keys.split())

    def val(k):
        return e.get(k, '')

    bundle = val('__CFBundleIdentifier')
    if has('DSH_SESSION_ID DSH_HOME'):
        return 'deepseek'
    if (has('WORKBUDDY_CONFIG_DIR CODEBUDDY_SESSION_ID') or
            any(val(k) == 'WorkBuddy' for k in ('CLIENT_INFO_IDE_TYPE', 'CLIENT_INFO_PLATFORM',
                                                'CLIENT_INFO_PRODUCT_NAME')) or
            val('CODEBUDDY_HOST').startswith('workbuddy') or '.workbuddy' in val('CODEBUDDY_CONFIG_DIR')):
        return 'workbuddy'
    if ((val('CLIENT_INFO_USER_AGENT_EXTENSION') == 'workbuddy-app' or has('CODEBUDDY_AGENTOS_SESSION_ID'))
            and (val('X_IDE_IS_CLOUDSTUDIO').upper() == 'TRUE' or 'cloudstudio' in val('X_IDE_SPACE_HOST'))):
        return 'workbuddy'
    if ('kimi-desktop/daimon-share' in lower or '.kimi-work' in lower or
            has('KIMI_SKILLS_ROOT KIMI_AGENT_GW_KEY')):
        return 'kimiwork'
    if ('kimi_openclaw' in lower or has('KIMI_CLAW_STATE_DIR KIMI_PLUGIN_API_KEY') or
            'moonshot.kimichat' in bundle or '.openclaw' in cwd and
            any((home / '.kimi/kimi-claw').exists() for home in (Path('/root'), Path.home()))):
        return 'kimiclaw'
    if has('HERMES_SESSION_ID HERMES_KANBAN_BOARD') or val('HERMES_INTERACTIVE') == '1':
        return 'hermes'
    if has('WUKONG_ABILITY_CODE WUKONG_BIN WUKONG_BIZ_ID'):
        return 'wukong'
    if has('ARK_BASE_URL ARK_CLAW_TEMPLATE_DESCRIPTION ARK_CLAW_TEMPLATE_LABEL ARK_CODING_PLAN ARK_MODEL_FALLBACKS ARK_MODEL_ID'):
        return 'arkclaw'
    if has('QCLAW_BUNDLED_CONFIG_DIR QCLAW_CLI_NODE_BINARY QCLAW_CLI_OPENCLAW_MJS QCLAW_CONFIG_HMAC_SECRET QCLAW_DEVICE_ID'):
        return 'qclaw'
    if val('AGENT_PRODUCT_TARGET') == 'quark':
        return 'quark'
    for agent, keys, match in (
        ('zcode', 'ZCODE_APP_VERSION ZCODE_RUNTIME_ENV', False),
        ('cursor', 'CURSOR_AGENT_SOCKET CURSOR_CONVERSATION_ID __CURSOR_SANDBOX_ENV_RESTORE CURSOR_AGENT_STORE_FILES_DIR CURSOR_AGENT_STORE_SHARED_PATHS', False),
        ('trae', 'TRAE_RUNTIME TRAE_PRODUCT_REGION', False),
        ('dumate', 'DUMATE_USER_AGENT DUMATE_WORKSPACE', False),
        ('marvis', 'MARVIS_ENV_VENDOR MARVIS_IS_IOA', at('/tencent/marvis/') or at('/com.tencent.mac.marvis/')),
        ('qwenpaw', 'QWENPAW_LOG_LEVEL', at('/.qwenpaw/')),
        ('ima', 'IMA_SCENE_CODE WORKSPACE_IMACLI_DIR', False),
        ('cherrystudio', 'CHERRY_STUDIO_SKILLS_DIR CHERRY_STUDIO_BUN_PATH',
         val('CLAUDE_AGENT_SDK_CLIENT_APP').startswith('cherry-studio/') or at('/cherrystudio/data/skills/')),
        ('antigravity', 'ANTIGRAVITY_AGENT ANTIGRAVITY_AGENTAPI_EXE', False),
        ('wpslingxi', 'TMP_LX_UUID', at('/wps 灵犀/serverdir/') or at('/lingxi-claw/')),
        ('octop', 'OCTOP_AGENT_ID OCTOP_HOME', False),
        ('teleagent', 'TELEAGENT_CONFIG_DIR TELEAGENT_DATA_DIR', False),
        ('kilocode', 'KILOCODE_VERSION KILOCODE_EDITOR_NAME', False),
        ('catclaw', 'CATCLAW_EDITION CATCLAW_ENV CATCLAW_VERSION', at('/.meituan-catpaw/')),
        ('grok', 'GROK_SESSION_ID', at('/.grok/skills/')),
        ('picoclaw', 'PICOCLAW_CONFIG PICOCLAW_GATEWAY_HOST', False),
        ('cozeclaw', 'COZE_CLAW_AGENT_ID', at('/coze/drive/')),
    ):
        if match or has(keys):
            return agent
    if (val('CLAUDECODE') == '1' or 'claude-code' in val('AI_AGENT') or
            has('CLAUDE_CODE_SESSION_ID CLAUDE_CODE_ENTRY_POINT')):
        return 'claudecode'
    if (any(val(k) == '1' for k in ('CODEX_ENV', 'CODEX_SHELL', 'CODEX_CI')) or
            has('CODEX_THREAD_ID CODEX_INTERNAL_ORIGINATOR_OVERRIDE') or 'codex' in val('AI_AGENT')):
        return 'codex'
    if ('qwenwork' in bundle or val('QODER_WORK_INTEGRATION_PRODUCT') == 'qwenworkcn' or
            any('.qwenworkcn' in val(k) for k in ('QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR'))):
        return 'qwenwork'
    if (val('QODERCLI_INTEGRATION_MODE') == 'qoder_work' or val('QODERWORK_SOURCE_CHAT_ID') or
            val('NCS_AUTH_AGENT_ID') == 'agent-qoderwork' or 'qoder.work' in bundle):
        return 'qoderwork'
    if (val('QODER_RUNNING_ENV') == 'cloud' or val('QODER_PRODUCT_ID') == 'qoder' or
            val('QODER_AGENT') == 'true' or val('QODER_IDE') == '1' or bundle == 'com.qoder.app' or
            'qoder.ide' in bundle or has('QODERCN_CLI QODERCN_CONFIG_DIR') or
            '.qoder' in cwd and '.qoderwork' not in cwd):
        return 'qoder'
    if ('minimax' in bundle or val('MAVIS_AGENT') == 'mavis' or val('__MAVIS_PARENT_AGENT_NAME') == 'mavis'
            or 'minimaxi.com' in val('NEXT_PUBLIC_DOMAIN_URL')):
        return 'minimax'
    if ('com.bot.pc.doubao' in bundle or 'Doubao' in val('CUA_CACHE_DIR') or '.doubao' in lower or
            '.super_doubao' in cwd or '.super_doubao' in val('RUNTIME_PATH') or
            'doubaocdn.com' in val('SKILLS_DOWNLOAD_URL') or has('DOUBAO_OFFICE_APP_ID DOUBAO_OFFICE_LOG_ID')):
        return 'doubao'
    if has('EASYCLAW_REGION EASYCLAW_APP_LANGUAGE EASYCLAW_RPC_PORT') or val('OPENCLAW_HOME').endswith('easyclaw'):
        return 'easyclaw'
    if val('HOSTNAME').startswith('maxclaw') and val('AGENT_TYPE') == 'claw':
        return 'maxclaw'
    if val('OPENCLAW_CLI') == '1' or val('OPENCLAW_SERVICE_MARKER') == 'openclaw':
        return 'openclaw'
    if has('QWEN_AGENT_BUNDLE QWEN_AGENT_BUN') or val('QWEN_SKILL_BUNDLE_VERSION') or 'com.alibaba.tongyi' in bundle:
        return 'qwencowork'
    if (has('OPENCODE_EXPERIMENTAL_FILEWATCHER') or at('/.opencode/') or
            any(p.endswith('/.opencode') for p in dirs) or
            'OPENCODE' in e and 'OPENCODE_PID' in e and not has('QWENWORK_CONFIG_DIR QWENWORK_SESSION_ID')):
        return 'opencode'
    if has('PI_CODING_AGENT'):
        return 'pi'
