/** Generated from the staged model catalog: exact sizes and SHA-256. Every file fits in one 32 MiB part, so its part hash is its own. */
export const CURATE_FILES = {
  'wing_side_cls.onnx': { path: 'curate_attributes/wing_side_cls.onnx', bytes: 6_145_566, sha256: '838b937146a10e76ed89af72827e7696830130a735403215aa44a1da65a62699' },
  'wingside.json': { path: 'curate_attributes/wingside.json', bytes: 599, sha256: '4df4e9982aa803d6036e4283f661a90fe5a8379501c2f9f418d4459b0cd403ac' },
  'museum_sex_adapt_w2.onnx': { path: 'curate_museum_sex/museum_sex_adapt_w2.onnx', bytes: 171_137, sha256: '949458e1a7fed938b9e8458cd44ad0dea235080bc73bb51067b4999c80ec2304' },
  'model.json': { path: 'curate_museum_sex/model.json', bytes: 247_720, sha256: '859f7ba47fc4386d9ff78e3c48176133c381de0a8d34b4fd79b7e50f8dfb8c79' },
  'eligibility.json': { path: 'curate_museum_sex/eligibility.json', bytes: 24_116, sha256: 'd19887dcf7a32eea9e574581afe64203f6766eb40bb602a5520d41820f10ab0d' },
  'calibration.json': { path: 'curate_museum_sex/calibration.json', bytes: 335, sha256: '1dd825052bd59e9bac048eedce06cff967a0a08e64288e3e0f53f7a76f6ecde0' },
  'envelope_det.onnx': { path: 'curate_ocr_envelope/envelope_det.onnx', bytes: 10_356_110, sha256: 'a3e9871869d0d599d811458adb200168c6fab0b5ea4275940d94af0765e6ff58' },
  'line_det.onnx': { path: 'curate_ocr_envelope/line_det.onnx', bytes: 4_766_440, sha256: '6bdf743af375b13fbbeeb47a91a40063af5bfb7a7f197f6df8cb990dc827e5d6' },
  'envelope_reader_rec.onnx': { path: 'curate_ocr_envelope/envelope_reader_rec.onnx', bytes: 7_851_673, sha256: 'dbd745a3aa275d90a3c60b114078ab697874bae34bc15e9947721be068846c3c' },
  'envelope_reader_rec_chars.json': { path: 'curate_ocr_envelope/envelope_reader_rec_chars.json', bytes: 2_754, sha256: '47baf8b794fd1aa9ec11ba4a77d1da52af34eca6b2422d2f40a57e84ff6e9b1b' },
  'museum_layout_det.onnx': { path: 'curate_ocr_pinlabel/museum_layout_det.onnx', bytes: 12_463_121, sha256: '9d7b9c3d9b50d885ac1f495b83a9cd2124ad5f292f1dadcfb79dfdb8bad20858' },
  'label_orient_4way_v3.onnx': { path: 'curate_ocr_pinlabel/label_orient_4way_v3.onnx', bytes: 4_198_270, sha256: 'd4cd8a46adf9c61f9f0902912ffe8c981a851e9f48a02b6685df61da9abe9714' },
  'slip_sex_cls_v3.onnx': { path: 'curate_ocr_pinlabel/slip_sex_cls_v3.onnx', bytes: 4_957_036, sha256: '90608f65411cddb8e8a1ac418eafc5e3417d9ed771205daffe75734897df6eb8' },
  'slip_sex_v4.onnx': { path: 'curate_ocr_pinlabel/slip_sex_v4.onnx', bytes: 4_957_036, sha256: '429d47a193a5b46f27751df0bf485f8343cc733e20411cde04c528d397e52fc1' },
  'ppocrv5_w3a_full_dev400.onnx': { path: 'curate_ocr_pinlabel/ppocrv5_w3a_full_dev400.onnx', bytes: 7_851_673, sha256: '2ba2df12924e78e71b06cea4d3d743ef7b7fc501d1e7f75dfc36ae6b1add0f89' },
  'compact_locality_tagger_full_dev400.json': { path: 'curate_ocr_pinlabel/compact_locality_tagger_full_dev400.json', bytes: 15_392, sha256: '94d674bc35bed40125237f6b1fff4ccf755db4a000d423581ce957262d4b062b' },
} as const
export type CurateFileName = keyof typeof CURATE_FILES

export const CURATE_PACK_FILES = {
  curate_attributes: ['wing_side_cls.onnx', 'wingside.json'],
  curate_museum_sex: ['museum_sex_adapt_w2.onnx', 'model.json', 'eligibility.json', 'calibration.json'],
  curate_ocr_envelope: ['envelope_det.onnx', 'line_det.onnx', 'envelope_reader_rec.onnx', 'envelope_reader_rec_chars.json'],
  curate_ocr_pinlabel: ['museum_layout_det.onnx', 'label_orient_4way_v3.onnx', 'slip_sex_cls_v3.onnx', 'slip_sex_v4.onnx', 'line_det.onnx', 'ppocrv5_w3a_full_dev400.onnx', 'envelope_reader_rec_chars.json', 'compact_locality_tagger_full_dev400.json'],
} as const satisfies Record<string, readonly CurateFileName[]>
export type CuratePackId = keyof typeof CURATE_PACK_FILES
