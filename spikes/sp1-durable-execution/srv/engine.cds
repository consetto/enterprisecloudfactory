service EngineService {
  action start(prefix : String, runs : Integer, steps : Integer, slowMs : Integer) returns String;
  event step { run : String; step : Integer; total : Integer; slowMs : Integer; }
  event tick {}
}
