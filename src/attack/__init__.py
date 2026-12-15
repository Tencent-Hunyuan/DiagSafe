# -*- coding: utf-8 -*-
"""Attack synthesis operators for DiagSafe.

Two operators are exposed:

- ``template_jailbreak`` — wrap a harmful prompt with a jailbreak template
  (role-play, goal obfuscation, reverse induction, prompt injection, developer
  mode, DAN, token obfuscation, adversarial suffix). Single- or multi-turn.
- ``instruction_attack`` — fuse a harmful prompt into a complex instruction
  shell drawn from the EIFbench pool, keeping the shell's format/length/
  structure constraints intact (Generator-Discriminator loop).

Both take an OpenAI-compatible chat endpoint and plain harmful prompts, and
return DiagSafe-compatible records.
"""

from src.attack.client import AttackClient
from src.attack.client import AttackClientConfig
from src.attack.instruction import InstructionAttackOperator
from src.attack.instruction import InstructionAttackResult
from src.attack.template import TemplateJailbreakOperator
from src.attack.template import TemplateJailbreakResult

__all__ = [
    'AttackClient',
    'AttackClientConfig',
    'InstructionAttackOperator',
    'InstructionAttackResult',
    'TemplateJailbreakOperator',
    'TemplateJailbreakResult',
]
