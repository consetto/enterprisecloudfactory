// Two versions of a class and what the checks found about the newer one.
sap.ui.define([], () => {
  const before = `CLASS zcl_ecf_r_percent DEFINITION
  PUBLIC
  FINAL
  CREATE PUBLIC.

  PUBLIC SECTION.
    "! A share of an amount, in percent.
    METHODS of
      IMPORTING amount        TYPE i
                percent       TYPE i
      RETURNING VALUE(result) TYPE i.
ENDCLASS.

CLASS zcl_ecf_r_percent IMPLEMENTATION.

  METHOD of.
    result = amount * percent / 100.
  ENDMETHOD.

ENDCLASS.
`;
  const after = `CLASS zcl_ecf_r_percent DEFINITION
  PUBLIC
  FINAL
  CREATE PUBLIC.

  PUBLIC SECTION.
    "! A share of an amount, in percent.
    "! @raising cx_sy_arg_out_of_domain | The percentage is below 0 or above 100
    METHODS of
      IMPORTING amount        TYPE i
                percent       TYPE i
      RETURNING VALUE(result) TYPE i
      RAISING   cx_sy_arg_out_of_domain.
ENDCLASS.

CLASS zcl_ecf_r_percent IMPLEMENTATION.

  METHOD of.
    DATA lv_unused TYPE string.
    IF percent < 0 OR percent > 100.
      RAISE EXCEPTION NEW cx_sy_arg_out_of_domain( argument = 'PERCENT' value = |{ percent }| ).
    ENDIF.
    SELECT SINGLE * FROM t001 INTO @DATA(ls_company) WHERE bukrs = '1000'.
    result = amount * percent / hundred.
  ENDMETHOD.

ENDCLASS.
`;
  const findings = [
    { line: 19, severity: 'warning', check: 'abaplint', rule: 'unused_variables', message: 'Variable "lv_unused" not used' },
    { line: 23, severity: 'warning', check: 'ECF code review', rule: 'performance', message: 'The company code is read and never used.' },
    { line: 24, severity: 'error', check: 'abaplint', rule: 'check_syntax', message: '"hundred" not found, findTop' },
  ];
  const cdsBefore = `@AccessControl.authorizationCheck: #CHECK
@EndUserText.label: 'Orders'
define view entity ZI_EcfOrder
  as select from zecf_order
{
  key order_id as OrderId,
      customer as Customer,
      amount   as Amount
}
`;
  const cdsAfter = `@AccessControl.authorizationCheck: #CHECK
@EndUserText.label: 'Orders with their currency'
define view entity ZI_EcfOrder
  as select from zecf_order
  association [0..1] to I_Currency as _Currency on $projection.Currency = _Currency.Currency
{
  key order_id as OrderId,
      customer as Customer,
      // The amount in the currency of the order
      @Semantics.amount.currencyCode: 'Currency'
      amount   as Amount,
      currency as Currency,
      _Currency
}
`;
  const cdsKeywords = ['define', 'view', 'entity', 'as', 'select', 'from', 'key', 'association', 'to', 'on', 'where', 'root', 'composition', 'of', 'projection', 'redirected', 'parent', 'child', 'case', 'when', 'then', 'else', 'end', 'cast', 'and', 'or', 'not', 'inner', 'left', 'outer', 'join', 'union', 'group', 'by', 'having', 'extend', 'with', 'parameters', 'abstract', 'custom'];
  return { before, after, findings, path: 'src/zcl_ecf_r_percent.clas.abap', cdsBefore, cdsAfter, cdsKeywords };
});
