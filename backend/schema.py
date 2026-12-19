
from pydantic import BaseModel, Field, field_validator
from typing import Optional
import re


class LineItem(BaseModel):
    description: str
    quantity: float
    unit_price: float
    line_total: float


class InvoiceData(BaseModel):
    vendor_name: Optional[str] = None
    invoice_date: Optional[str] = None
    subtotal: Optional[float] = None
    tax_amount: Optional[float] = None
    shipping_amount: Optional[float] = None
    discount_amount: Optional[float] = None
    total_amount: Optional[float] = None
    line_items: list[LineItem] = Field(default_factory=list)

    @field_validator("invoice_date")
    @classmethod
    def validate_date_format(cls, v):
        if v is None:
            return v
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", v):
            raise ValueError(
                f"invoice_date must be YYYY-MM-DD, got '{v}'"
            )
        return v

    def fixable_errors(self) -> list[str]:
        errors = []

        if self.total_amount is not None and self.total_amount <= 0:
            errors.append(
                f"total_amount is invalid (<= 0): {self.total_amount}"
            )

        for i, item in enumerate(self.line_items):
            computed = item.quantity * item.unit_price
            if abs(computed - item.line_total) > 0.01:
                errors.append(
                    f"line_items[{i}] math error: "
                    f"{item.quantity} x {item.unit_price} "
                    f"= {computed:.2f}, but line_total is "
                    f"{item.line_total:.2f}"
                )

        return errors

    def ambiguity_flags(self) -> list[str]:
        flags = []

        if not self.vendor_name or not self.vendor_name.strip():
            flags.append("vendor_name is missing from the document")

        if not self.invoice_date:
            flags.append("invoice_date is missing from the document")

        if self.total_amount is None:
            flags.append("total_amount is missing from the document")

        # Compare line items with the subtotal, NOT the final total.
        # Tax, shipping and other charges can make the final total higher.
        if self.subtotal is not None and self.line_items:
            computed = sum(item.line_total for item in self.line_items)

            if abs(computed - self.subtotal) > 0.01:
                flags.append(
                    f"line items sum to {computed:.2f} but printed "
                    f"subtotal is {self.subtotal:.2f} — "
                    f"document itself is inconsistent"
                )

        return flags

