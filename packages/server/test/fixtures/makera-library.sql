-- A stand-in for Makera Studio's makera_library.db, for tests and the e2e stack: the tables and
-- columns the controller reads, with a few made-up cutters and cutting data (not Makera's numbers).
CREATE TABLE t_MakeraCutterGroup (cutterGroupid TEXT PRIMARY KEY NOT NULL, name TEXT, parentId TEXT, lastUpdateDate TEXT);
CREATE TABLE t_MakeraCutterList (cutterId TEXT PRIMARY KEY NOT NULL, groupId TEXT, cutterName TEXT, cutterNumber INTEGER, cutterCategoryId INTEGER, cutterDiameter REAL, cutterStickoutLength REAL, cutterShoulderLength REAL, cutterFluteLength REAL, cutterMaxDiameter REAL, cutterTipDiameter REAL, cutterCornerRadius REAL, cutterAngle REAL, cutterHalfAngle REAL, threadSpecification REAL, pitch REAL, threadAngle REAL, drillDiameter REAL, sellProduct INTEGER, g_ID TEXT, metalDuty INTEGER, lastUpdateDate TEXT);
CREATE TABLE t_MaterialCategory (materialCategoryID TEXT PRIMARY KEY NOT NULL, materialCategoryName TEXT, materialPic BLOB, metalDuty INTEGER, lastUpdateDate TEXT);
CREATE TABLE t_MaterialList (materialID TEXT PRIMARY KEY NOT NULL, materialCategoryID TEXT, materialSubcategoryName TEXT, lastUpdateDate TEXT);
CREATE TABLE t_MakeraCutterProperties (propertiesId TEXT PRIMARY KEY NOT NULL, materialId TEXT, cutterID TEXT, spindleSpeed INTEGER, feedRate INTEGER, plungeFeedRate REAL, stepDown REAL, stepOver REAL, stepOverPercent REAL, coolant INTEGER);

INSERT INTO t_MakeraCutterGroup VALUES
  ('g-flat', 'Flat End', NULL, NULL),
  ('g-flat-metal', 'Single Flute Metal', 'g-flat', NULL),
  ('g-flat-non', 'Single Flute Non Metal', 'g-flat', NULL),
  ('g-ball', 'Ball Nose', NULL, NULL),
  ('g-ball-non', 'Ball Nose Non Metal', 'g-ball', NULL),
  ('g-engr', 'Engraving', NULL, NULL),
  ('g-engr-metal', 'Single Flute Metal', 'g-engr', NULL),
  ('g-chamfer', 'Chamfering Bits', 'g-engr', NULL),
  ('g-drill', 'Drill', NULL, NULL);

INSERT INTO t_MakeraCutterList (cutterId, groupId, cutterName, cutterDiameter, cutterFluteLength, cutterMaxDiameter, cutterTipDiameter, cutterCornerRadius, cutterAngle, g_ID, metalDuty) VALUES
  ('c-flat2', 'g-flat-non', '3.175*2*12mm Flat End', 3.175, 12, 2, 2, NULL, NULL, '900000000001', 0),
  ('c-flat6', 'g-flat-non', '6*22mm Flat End', 6, 22, 6, 6, NULL, NULL, '900000000002', 0),
  ('c-flat25m', 'g-flat-metal', '3.175*2.5*12mm Flat End(Metal)', 3.175, 12, 2.5, 2.5, NULL, NULL, '900000000003', 1),
  ('c-flat6m', 'g-flat-metal', '6*17mm Flat End(Metal)', 6, 17, 6, 6, NULL, NULL, '112131605017', 1),
  ('c-ball1', 'g-ball-non', '3.175*1*4mm Ball Nose', 3.175, 4, 1, 1, 0.5, NULL, '900000000005', 0),
  ('c-engr', 'g-engr-metal', '3.175*0.2mm*30º Engraving(Metal)', 3.175, 5, 3.175, 0.2, NULL, NULL, '900000000006', 1),
  ('c-chamfer', 'g-chamfer', '4mm*90º Chamfer', 4, 2, 4, 0.1, NULL, 90, '900000000007', 1),
  ('c-drill2', 'g-drill', '3.175*2*12mm Drill', 3.175, 12, 2, 2, NULL, NULL, '900000000008', 1);

INSERT INTO t_MaterialCategory (materialCategoryID, materialCategoryName, metalDuty) VALUES
  ('mc-wood', 'Wood', 0), ('mc-plastic', 'Plastic', 0), ('mc-alu', 'Aluminum Alloys', 1), ('mc-cu', 'Copper Alloys', 1);

INSERT INTO t_MaterialList VALUES
  ('m-6061', 'mc-alu', '6061 Aluminum', NULL),
  ('m-brass', 'mc-cu', 'Brass', NULL),
  ('m-delrin', 'mc-plastic', 'Delrin', NULL),
  ('m-hard', 'mc-wood', 'Hardwood', NULL);

INSERT INTO t_MakeraCutterProperties (propertiesId, materialId, cutterID, spindleSpeed, feedRate, plungeFeedRate, stepDown, stepOver, coolant) VALUES
  ('p1', 'm-delrin', 'c-flat2', 10000, 900, 300, 0.5, 1.0, 0),
  ('p2', 'm-hard', 'c-flat2', 10000, 900, 300, 0.5, 1.0, 0),
  ('p3', 'm-delrin', 'c-flat6', 10000, 1200, 300, 1.0, 3.0, 0),
  ('p4', 'm-6061', 'c-flat25m', 12000, 450, 150, 0.2, 1.2, 1),
  ('p5', 'm-brass', 'c-flat25m', 12000, 300, 100, 0.1, 1.2, 1),
  ('p6', 'm-delrin', 'c-flat25m', 10000, 900, 300, 1.0, 1.2, 0),
  ('p7', 'm-6061', 'c-flat6m', 12000, 600, 200, 0.3, 3.0, 1),
  ('p8', 'm-delrin', 'c-ball1', 12000, 600, 200, 0.2, 0.1, 0),
  ('p9', 'm-6061', 'c-engr', 12000, 300, 100, 0.05, 0.05, 1),
  ('p10', 'm-6061', 'c-chamfer', 12000, 400, 100, 0.1, 0.1, 1),
  ('p11', 'm-6061', 'c-drill2', 8000, 100, 60, 0.5, 0, 1);
