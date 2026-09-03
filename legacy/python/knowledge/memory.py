"""
Thin vector memory abstraction — delegates to KnowledgeStore but exposes a
`Memory` protocol familiar from Agentflow (3-layer memory concept).

Used by specialists that want `memory.search()` without importing KnowledgeStore directly.
"""

from __future__ import annotations

from typing import Any, Dict, List

from .store import KnowledgeStore


class Memory:
    def __init__(self, store: KnowledgeStore) -> None:
        self.store = store

    def remember(self, title: str, content: str, **kwargs: Any) -> Any:  # type: ignore
        return self.store.put(title=title, content=content, **kwargs)  # type: ignore

    def recall(self, query: str, top_k: int = 5, **kwargs: Any) -> List[Dict[str, Any]]:  # type: ignore
        return self.store.search(query, top_k=top_k, **kwargs)  # type: ignore

    def injection(self, query: str, role: str | None = None) -> str:
        return self.store.to_context_injection(query, role=role)  # type: ignore
