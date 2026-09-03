"""Typed errors — every failure is explicit, not a bare Exception."""

class CompanAIError(Exception):
    """Base."""

class SessionError(CompanAIError): pass
class ProcessError(CompanAIError): pass
class DecisionError(CompanAIError): pass
class SpecialistError(CompanAIError): pass
class KnowledgeError(CompanAIError): pass
class BudgetExceeded(CompanAIError): pass
class ApprovalError(CompanAIError): pass
class ArtefactError(CompanAIError): pass
