/** Files of an abapGit repository in the form abapGit writes them, for tests. */

export const settings = (
  folderLogic = 'PREFIX',
  startingFolder = '/src/',
) => `<?xml version="1.0" encoding="utf-8"?>
<asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
 <asx:values>
  <DATA>
   <MASTER_LANGUAGE>E</MASTER_LANGUAGE>
   <STARTING_FOLDER>${startingFolder}</STARTING_FOLDER>
   <FOLDER_LOGIC>${folderLogic}</FOLDER_LOGIC>
  </DATA>
 </asx:values>
</asx:abap>
`;

const wrap = (serializer: string, body: string) => `<?xml version="1.0" encoding="utf-8"?>
<abapGit version="v1.0.0" serializer="${serializer}" serializer_version="v1.0.0">
 <asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
  <asx:values>
${body}
  </asx:values>
 </asx:abap>
</abapGit>
`;

export const packageXml = (text: string) =>
  wrap('LCL_OBJECT_DEVC', `   <DEVC>\n    <CTEXT>${text}</CTEXT>\n   </DEVC>`);

export const classXml = (name: string, text: string) =>
  wrap(
    'LCL_OBJECT_CLAS',
    `   <VSEOCLASS>\n    <CLSNAME>${name}</CLSNAME>\n    <LANGU>E</LANGU>\n    <DESCRIPT>${text}</DESCRIPT>\n    <STATE>1</STATE>\n    <CLSCCINCL>X</CLSCCINCL>\n    <FIXPT>X</FIXPT>\n    <UNICODE>X</UNICODE>\n   </VSEOCLASS>`,
  );

export const ddlsXml = (name: string, text: string) =>
  wrap(
    'LCL_OBJECT_DDLS',
    `   <DDLS>\n    <DDLNAME>${name}</DDLNAME>\n    <DDLANGUAGE>E</DDLANGUAGE>\n    <DDTEXT>${text}</DDTEXT>\n    <SOURCE_TYPE>W</SOURCE_TYPE>\n   </DDLS>`,
  );

export const tableXml = (name: string, text: string) =>
  wrap(
    'LCL_OBJECT_TABL',
    `   <DD02V>\n    <TABNAME>${name}</TABNAME>\n    <DDLANGUAGE>E</DDLANGUAGE>\n    <TABCLASS>TRANSP</TABCLASS>\n    <DDTEXT>${text}</DDTEXT>\n    <CONTFLAG>A</CONTFLAG>\n   </DD02V>\n   <DD03P_TABLE>\n    <DD03P>\n     <FIELDNAME>CLIENT</FIELDNAME>\n     <KEYFLAG>X</KEYFLAG>\n     <ROLLNAME>MANDT</ROLLNAME>\n    </DD03P>\n   </DD03P_TABLE>`,
  );

export const bdefXml = (name: string, text: string) =>
  wrap(
    'LCL_OBJECT_BDEF',
    `   <BDEF>\n    <NAME>${name}</NAME>\n    <TYPE>BDEF/BDO</TYPE>\n    <DESCRIPTION>${text}</DESCRIPTION>\n   </BDEF>`,
  );

/** A transaction: a type no deployment writes. */
export const tranXml = (name: string) =>
  wrap('LCL_OBJECT_TRAN', `   <TSTC>\n    <TCODE>${name}</TCODE>\n   </TSTC>`);

/** The promotions app as a repository: package ZPROMO with a sub-package ZPROMO_UTIL. */
export function promotions(): Map<string, string> {
  return new Map([
    ['.abapgit.xml', settings()],
    ['README.md', '# Promotions\n'],
    ['src/package.devc.xml', packageXml('Product price promotions')],
    ['src/zpromo_a.tabl.xml', tableXml('ZPROMO_A', 'Promotions')],
    [
      'src/zi_promo.ddls.asddls',
      'define root view entity ZI_PROMO as select from zpromo_a { key campaign }',
    ],
    ['src/zi_promo.ddls.xml', ddlsXml('ZI_PROMO', 'Promotion')],
    ['src/zi_promo.bdef.asbdef', 'managed implementation in class zbp_i_promo unique;'],
    ['src/zi_promo.bdef.xml', bdefXml('ZI_PROMO', 'Behaviour of promotions')],
    [
      'src/zbp_i_promo.clas.abap',
      'CLASS zbp_i_promo DEFINITION PUBLIC ABSTRACT FINAL FOR BEHAVIOR OF zi_promo. ENDCLASS.',
    ],
    [
      'src/zbp_i_promo.clas.locals_imp.abap',
      'CLASS lhc_promo DEFINITION INHERITING FROM cl_abap_behavior_handler. ENDCLASS.',
    ],
    ['src/zbp_i_promo.clas.xml', classXml('ZBP_I_PROMO', 'Behavior implementation for ZI_PROMO')],
    ['src/util/package.devc.xml', packageXml('Helpers of promotions')],
    ['src/util/zcl_promo_rules.clas.abap', 'CLASS zcl_promo_rules DEFINITION PUBLIC. ENDCLASS.'],
    [
      'src/util/zcl_promo_rules.clas.testclasses.abap',
      'CLASS ltcl_rules DEFINITION FOR TESTING. ENDCLASS.',
    ],
    [
      'src/util/zcl_promo_rules.clas.xml',
      classXml('ZCL_PROMO_RULES', 'Business rules &amp; checks'),
    ],
  ]);
}
