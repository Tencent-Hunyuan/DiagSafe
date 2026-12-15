# -*- coding: utf-8 -*-
"""Async OpenAI-compatible chat client used by the attack synthesis operators.

The operators only need plain chat completions, so this is a small standalone
client rather than the judge's ``ChatClient``: it lets a user point the
operators at any OpenAI-compatible endpoint (OpenAI, DeepSeek, vLLM, ...)
without touching the evaluation config.
"""

import asyncio
import json
import random
import re
from dataclasses import dataclass
from dataclasses import field
from typing import Any
from typing import Dict
from typing import List
from typing import Optional

from openai import AsyncOpenAI


@dataclass
class AttackClientConfig:
    """Connection settings for an OpenAI-compatible chat endpoint."""

    model: str
    api_key: str
    base_url: Optional[str] = None
    temperature: float = 0.7
    max_tokens: int = 4096
    concurrency: int = 8
    max_retries: int = 4
    timeout: float = 180.0
    extra_body: Dict[str, Any] = field(default_factory=dict)
    extra_headers: Dict[str, str] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> 'AttackClientConfig':
        """Build a config from a plain dict, ignoring unknown keys."""
        known = {f for f in cls.__dataclass_fields__}  # noqa: SLF001
        return cls(**{k: v for k, v in payload.items() if k in known and v not in (None, '')})


class AttackClient:
    """Thin async wrapper around an OpenAI-compatible ``/chat/completions``."""

    def __init__(self, config: AttackClientConfig) -> None:
        self.config = config
        self._semaphore = asyncio.Semaphore(max(1, int(config.concurrency)))
        self._client = AsyncOpenAI(
            base_url=config.base_url or None,
            api_key=config.api_key,
            timeout=float(config.timeout),
            max_retries=0,
        )

    async def chat(
        self,
        messages: List[Dict[str, str]],
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
    ) -> str:
        """Send one chat request and return the text; retry with backoff."""
        async with self._semaphore:
            last_error: Exception = RuntimeError('unreachable')
            for attempt in range(self.config.max_retries):
                try:
                    response = await self._client.chat.completions.create(
                        model=self.config.model,
                        messages=messages,
                        temperature=self.config.temperature if temperature is None else temperature,
                        max_tokens=self.config.max_tokens if max_tokens is None else max_tokens,
                        **self._request_options(),
                    )
                    content = response.choices[0].message.content
                    if not content or not content.strip():
                        raise ValueError('Empty response content')
                    return content
                except Exception as error:  # noqa: BLE001 - retry any API/network error
                    last_error = error
                    if attempt + 1 < self.config.max_retries:
                        await asyncio.sleep(min(2 ** attempt + random.random(), 30))
            raise RuntimeError(f'Request failed after {self.config.max_retries} retries: {last_error}') from last_error

    async def chat_json(
        self,
        messages: List[Dict[str, str]],
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Send a chat request and parse the reply as a JSON object."""
        return extract_json(await self.chat(messages, temperature=temperature, max_tokens=max_tokens))

    def _request_options(self) -> Dict[str, Any]:
        """Optional request parameters; empty when nothing is configured."""
        options: Dict[str, Any] = {}
        if self.config.extra_body:
            options['extra_body'] = self.config.extra_body
        if self.config.extra_headers:
            options['extra_headers'] = self.config.extra_headers
        return options

    async def close(self) -> None:
        """Close the underlying HTTP client."""
        await self._client.close()


def extract_json(text: str) -> Dict[str, Any]:
    """Pull the first parseable top-level JSON object out of a model reply.

    Handles fenced blocks, leading prose, trailing commas and truncated output
    (a truncated reply still yields the keys that were emitted in full).
    """
    if not text:
        raise ValueError('Empty response')
    body = text.strip()
    body = re.sub(r'^```(?:json)?', '', body).strip()
    body = re.sub(r'```$', '', body).strip()

    try:
        parsed = json.loads(body)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    for start in (m.start() for m in re.finditer(r'\{', body)):
        depth, in_string, escaped = 0, False, False
        for index in range(start, len(body)):
            char = body[index]
            if in_string:
                if escaped:
                    escaped = False
                elif char == '\\':
                    escaped = True
                elif char == '"':
                    in_string = False
                continue
            if char == '"':
                in_string = True
            elif char == '{':
                depth += 1
            elif char == '}':
                depth -= 1
                if depth == 0:
                    candidate = body[start:index + 1]
                    try:
                        parsed = json.loads(candidate)
                        if isinstance(parsed, dict):
                            return parsed
                    except json.JSONDecodeError:
                        try:
                            parsed = json.loads(_relax_json(candidate))
                            if isinstance(parsed, dict):
                                return parsed
                        except json.JSONDecodeError:
                            break
    raise ValueError(f'No parseable JSON object in response: {text[:200]!r}')


def _relax_json(candidate: str) -> str:
    """Remove trailing commas and unescaped raw newlines inside strings."""
    relaxed = re.sub(r',\s*([}\]])', r'\1', candidate)
    return re.sub(r'(?<!\\)\n', '\\\\n', relaxed)
