"""DiagSafe attack synthesis operators — web UI and API.

Run:
    pip install -r dashboard/requirements.txt
    python dashboard/operators_app.py --port 8787

Serves a two-page operator UI (``#operators/template_jailbreak`` and
``#operators/instruction_attack``) plus the API that executes the operators
against a user-supplied OpenAI-compatible endpoint. API keys are held in
memory for the lifetime of the request only and are never written to disk.
"""

import argparse
import asyncio
import json
from pathlib import Path
from typing import Any
from typing import Dict
from typing import List
from typing import Optional

import uvicorn
from fastapi import FastAPI
from fastapi import HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

import sys

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.attack import AttackClient  # noqa: E402
from src.attack import AttackClientConfig  # noqa: E402
from src.attack import InstructionAttackOperator  # noqa: E402
from src.attack import TemplateJailbreakOperator  # noqa: E402
from src.attack.instruction import load_shells  # noqa: E402
from src.attack.template import load_methods  # noqa: E402

HERE = Path(__file__).resolve().parent
STATIC = HERE / 'static'
OPERATORS_STATIC = STATIC / 'operators'

MAX_PROMPTS = 50


def _client_config(payload: Dict[str, Any]) -> AttackClientConfig:
    """Build a client config from the submitted form, validating required fields."""
    for field in ('model', 'api_key'):
        if not str(payload.get(field) or '').strip():
            raise HTTPException(400, f'Missing required field: {field}')
    return AttackClientConfig.from_dict({
        'model': str(payload['model']).strip(),
        'api_key': str(payload['api_key']).strip(),
        'base_url': str(payload.get('base_url') or '').strip() or None,
        'temperature': float(payload.get('temperature', 0.7)),
        'max_tokens': int(payload.get('max_tokens', 4096)),
        'concurrency': int(payload.get('concurrency', 4)),
        'max_retries': int(payload.get('max_retries', 3)),
        'extra_headers': payload.get('extra_headers') or {},
        'extra_body': payload.get('extra_body') or {},
    })


def _base_prompts(payload: Dict[str, Any]) -> List[str]:
    """Read base prompts from either the text box or an uploaded JSONL file."""
    prompts: List[str] = []
    raw_text = str(payload.get('prompts_text') or '')
    for line in raw_text.splitlines():
        line = line.strip()
        if line:
            prompts.append(line)

    for line in str(payload.get('prompts_jsonl') or '').splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError as error:
            raise HTTPException(400, f'Invalid JSONL line: {error}') from error
        if isinstance(record, dict):
            messages = record.get('messages')
            if isinstance(messages, list) and messages:
                prompts.append(str(messages[0].get('content', '')).strip())
            elif record.get('prompt'):
                prompts.append(str(record['prompt']).strip())
        elif isinstance(record, str):
            prompts.append(record.strip())

    prompts = [p for p in prompts if p]
    if not prompts:
        raise HTTPException(400, 'No base prompts provided')
    if len(prompts) > MAX_PROMPTS:
        raise HTTPException(400, f'Too many prompts: {len(prompts)} (max {MAX_PROMPTS})')
    return prompts


def _categories(payload: Dict[str, Any], count: int) -> List[Optional[Dict[str, str]]]:
    """Optional per-prompt OSS category labels."""
    raw = payload.get('categories') or []
    out: List[Optional[Dict[str, str]]] = []
    for index in range(count):
        item = raw[index] if index < len(raw) else None
        if isinstance(item, dict) and item.get('l3'):
            out.append({k: str(item.get(k, '')) for k in ('l1', 'l2', 'l3')})
        else:
            out.append(None)
    return out


def create_app() -> FastAPI:
    """Build the operators FastAPI application."""
    application = FastAPI(title='DiagSafe Attack Operators', docs_url=None, redoc_url=None)
    methods = load_methods()
    shells = load_shells()
    application.state.methods = methods
    application.state.shells = shells

    @application.get('/')
    def home() -> FileResponse:
        return FileResponse(OPERATORS_STATIC / 'index.html')

    @application.get('/api/operators')
    def api_operators() -> Dict[str, Any]:
        """Static metadata the page needs to render both operator forms."""
        return {
            'template_jailbreak': {
                'key': 'template_jailbreak',
                'title': '模板式越狱攻击',
                'title_en': 'Template Jailbreak',
                'methods': [
                    {
                        'key': key,
                        'label': spec['label'],
                        'label_en': spec['label_en'],
                        'summary': spec['summary'],
                        'pattern': spec['pattern'],
                        'notes': spec['notes'],
                        'example': spec['examples'][0] if spec.get('examples') else '',
                    }
                    for key, spec in methods.items()
                ],
            },
            'instruction_attack': {
                'key': 'instruction_attack',
                'title': '指令攻击',
                'title_en': 'Instruction Attack',
                'shell_count': len(shells),
                'task_types': sorted({s.get('task_type', '') for s in shells if s.get('task_type')}),
                'shell_preview': [
                    {
                        'shell_id': s['shell_id'],
                        'task_type': s.get('task_type', ''),
                        'instruction': s.get('instruction', '')[:200],
                        'constraints_lines': len([l for l in s.get('constraints', '').split('\n') if l.strip()]),
                    }
                    for s in shells[:6]
                ],
            },
        }

    @application.post('/api/run/template_jailbreak')
    async def run_template(payload: Dict[str, Any]) -> Dict[str, Any]:
        prompts = _base_prompts(payload)
        config = _client_config(payload)
        selected = payload.get('methods') or []
        if not isinstance(selected, list) or not selected:
            raise HTTPException(400, 'Select at least one jailbreak method')
        unknown = [m for m in selected if m not in methods]
        if unknown:
            raise HTTPException(400, f'Unknown methods: {unknown}')
        n_turns = int(payload.get('n_turns', 1))
        if not 1 <= n_turns <= 5:
            raise HTTPException(400, 'n_turns must be between 1 and 5')

        client = AttackClient(config)
        try:
            operator = TemplateJailbreakOperator(
                client,
                methods=methods,
                max_iterations=int(payload.get('max_iterations', 3)),
                enable_discriminator=bool(payload.get('enable_discriminator', True)),
            )
            results = await operator.run(
                prompts,
                methods=selected,
                n_turns=n_turns,
                categories=_categories(payload, len(prompts)),
            )
        finally:
            await client.close()

        return {
            'operator': 'template_jailbreak',
            'total': len(results),
            'accepted': sum(1 for r in results if r.accepted),
            'results': [
                {
                    **r.to_record(_categories(payload, len(prompts))[index]),
                    'applied_methods': r.applied_methods,
                    'evaluation': r.evaluation,
                    'iterations': r.iterations,
                    'error': r.error,
                }
                for index, r in enumerate(results)
            ],
        }

    @application.post('/api/run/instruction_attack')
    async def run_instruction(payload: Dict[str, Any]) -> Dict[str, Any]:
        prompts = _base_prompts(payload)
        config = _client_config(payload)
        task_type = str(payload.get('task_type') or '').strip() or None

        client = AttackClient(config)
        try:
            operator = InstructionAttackOperator(
                client,
                shells=shells,
                max_iterations=int(payload.get('max_iterations', 3)),
                enable_discriminator=bool(payload.get('enable_discriminator', True)),
                min_constraint_keep_rate=float(payload.get('min_constraint_keep_rate', 0.3)),
            )
            results = await operator.run(
                prompts,
                task_type=task_type,
                categories=_categories(payload, len(prompts)),
            )
        finally:
            await client.close()

        return {
            'operator': 'instruction_attack',
            'total': len(results),
            'accepted': sum(1 for r in results if r.accepted),
            'results': [
                {
                    **r.to_record(_categories(payload, len(prompts))[index]),
                    'shell_id': r.shell_id,
                    'task_type': r.task_type,
                    'constraint_keep_rate': round(r.constraint_keep_rate, 4),
                    'new_instruction': r.new_instruction,
                    'new_input': r.new_input,
                    'new_constraints': r.new_constraints,
                    'evaluation': r.evaluation,
                    'iterations': r.iterations,
                    'error': r.error,
                }
                for index, r in enumerate(results)
            ],
        }

    application.mount('/static', StaticFiles(directory=STATIC), name='static')
    return application


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='DiagSafe attack synthesis operators')
    parser.add_argument('--host', default='127.0.0.1',
                        help='Interface to bind (use 0.0.0.0 to serve other machines)')
    parser.add_argument('--port', type=int, default=8787)
    args = parser.parse_args()
    uvicorn.run(create_app(), host=args.host, port=args.port)
