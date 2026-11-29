namespace sp1;

// One row per (run, step): the effect that must happen exactly once.
entity Effects {
  key run      : String(40);
  key step     : Integer;
      instance : String(10);
      at       : Timestamp;
}

// One row per invocation of the handler, written in its own transaction so that it survives a rollback.
entity Attempts {
  key ID       : UUID;
      run      : String(40);
      step     : Integer;
      instance : String(10);
      at       : Timestamp;
}

// One row per execution of the scheduled task.
entity Ticks {
  key ID       : UUID;
      instance : String(10);
      at       : Timestamp;
}
