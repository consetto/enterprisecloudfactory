using RunService from '../../srv/runs/run-service';

// How runs are shown in the UI (requirements UI-07, UI-08; architecture, section 7.16).

annotate RunService.Runs with {
  ID          @UI.Hidden;
  displayId   @title: 'Work item';
  title       @title: 'Title';
  kind        @title: 'Kind';
  workItem    @title: 'Key in Cloud ALM';
  template    @title: 'Template';
  status      @title: 'Status'  @Common.Text: statusText  @Common.TextArrangement: #TextOnly;
  statusText  @title: 'Status'  @UI.HiddenFilter;
  stage       @title: 'Stage';
  round       @title: 'Round';
  step        @title: 'Step';
  overdue     @title: 'Overdue';
  asked       @title: 'Waits for';
  askedOf     @title: 'Role asked'  @Common.Text: askedOfText  @Common.TextArrangement: #TextOnly;
  askedOfText @title: 'Role asked'  @UI.HiddenFilter;
  detail      @title: 'What is asked'  @UI.MultiLineText;
  since       @title: 'Since';
  dueAt       @title: 'Due';
  accountable @title: 'Accountable';
  startedBy   @title: 'Started by';
  startedAt   @title: 'Started';
  endedAt     @title: 'Ended';
  endReason   @title: 'How it ended';
  endDetail   @title: 'Why it ended';
  waiting     @title: 'Waits for a person';
  forMe       @title: 'Waits for me';
  project     @title: 'Project'  @Common.Text: project.name  @Common.TextArrangement: #TextOnly;
  workItemUrl @UI.Hidden;
  statusColour @UI.Hidden;
  events      @UI.Hidden;
  revision    @UI.Hidden;
  changedAt   @UI.Hidden;
  canPause    @UI.Hidden;
  canResume   @UI.Hidden;
  canCancel   @UI.Hidden;
  canRetry    @UI.Hidden;
  canStartStage @UI.Hidden;
  canAttach   @UI.Hidden;
  canName     @UI.Hidden;
  hasChange   @UI.Hidden;
  costSpent    @title: 'Cost of its agents so far, in US dollars';
  costLimitNow @title: 'Most the run may cost, in US dollars';
  costLimit    @UI.Hidden;
  canRaiseCost @UI.Hidden;
};

annotate RunService.Runs with @(
  UI.HeaderInfo                    : {
    TypeName      : 'Run',
    TypeNamePlural: 'Runs',
    Title         : {Value: displayId},
    Description   : {Value: title}
  },
  UI.SelectionFields               : [
    status,
    template,
    project_ID
  ],
  UI.LineItem                      : [
    {Value: displayId},
    {Value: title},
    {
      Value      : status,
      Criticality: statusColour
    },
    {Value: stage},
    {Value: asked},
    {Value: template},
    {Value: project_ID},
    {Value: startedAt},
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.EntityContainer/start',
      Label : 'Start a run'
    }
  ],
  // The work list: what is asked, of whom, since when.
  UI.LineItem #work                : [
    {Value: displayId},
    {Value: title},
    {
      Value      : asked,
      Criticality: statusColour
    },
    {Value: detail},
    {Value: stage},
    {Value: since},
    {Value: dueAt},
    {Value: project_ID}
  ],
  UI.SelectionPresentationVariant #mine   : {
    Text               : 'For me',
    SelectionVariant   : {SelectOptions: [
      {
        PropertyName: forMe,
        Ranges      : [{
          Sign  : #I,
          Option: #EQ,
          Low   : true
        }]
      },
      {
        PropertyName: waiting,
        Ranges      : [{
          Sign  : #I,
          Option: #EQ,
          Low   : true
        }]
      }
    ]},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem#work'],
      SortOrder     : [{Property: since}]
    }
  },
  UI.SelectionPresentationVariant #waiting: {
    Text               : 'All waiting',
    SelectionVariant   : {SelectOptions: [{
      PropertyName: waiting,
      Ranges      : [{
        Sign  : #I,
        Option: #EQ,
        Low   : true
      }]
    }]},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem#work'],
      SortOrder     : [{Property: since}]
    }
  },
  UI.PresentationVariant           : {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{
      Property  : startedAt,
      Descending: true
    }]
  },
  UI.HeaderFacets                  : [
    {
      $Type : 'UI.ReferenceFacet',
      Target: '@UI.FieldGroup#Now',
      Label : 'Now'
    },
    {
      $Type : 'UI.ReferenceFacet',
      Target: '@UI.FieldGroup#Run',
      Label : 'Run'
    },
    {
      $Type : 'UI.ReferenceFacet',
      Target: '@UI.FieldGroup#Links',
      Label : 'Elsewhere'
    }
  ],
  UI.FieldGroup #Now               : {Data: [
    {
      Value      : status,
      Criticality: statusColour
    },
    {Value: stage},
    {Value: round},
    {Value: asked},
    {Value: detail},
    {Value: dueAt}
  ]},
  UI.FieldGroup #Run               : {Data: [
    {Value: template},
    {Value: project_ID},
    {Value: accountable},
    {Value: startedAt},
    {Value: startedBy},
    {Value: endedAt},
    {Value: endReason},
    {Value: costSpent},
    {Value: costLimitNow}
  ]},
  UI.FieldGroup #Links             : {Data: [
    {
      $Type: 'UI.DataFieldWithUrl',
      Value: displayId,
      Url  : workItemUrl,
      Label: 'Work item in Cloud ALM'
    },
    {
      $Type: 'UI.DataFieldWithUrl',
      Value: pullRequest.number,
      Url  : pullRequest.url,
      Label: 'Pull request'
    },
    {
      Value: pullRequest.state,
      Label: 'State of the pull request'
    },
    {
      Value: feature.displayId,
      Label: 'Feature'
    }
  ]},
  UI.Identification                : [
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.startStage',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canStartStage'}}},
      Label : 'Start the stage'
    },
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.retry',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canRetry'}}},
      Label : 'Run the step again'
    },
    // "Attach a pull request" is an action of the page's own (manifest): it looks first whether
    // there is a pull request to choose.
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.nameFeature',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canName'}}},
      Label : 'Name the feature'
    },
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.nameTransport',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canName'}}},
      Label : 'Name the transport request'
    },
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.raiseCostLimit',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canRaiseCost'}}},
      Label : 'Raise the cost limit'
    },
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.pause',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canPause'}}},
      Label : 'Pause'
    },
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.resume',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canResume'}}},
      Label : 'Resume'
    },
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.cancel',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canCancel'}}},
      Label : 'Cancel the run'
    }
  ],
  UI.Facets                        : [
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Steps',
      Label : 'Steps',
      Target: 'steps/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Stages',
      Label : 'Stages',
      Target: 'stages/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Results',
      Label : 'Results',
      Target: 'artifacts/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'AgentCalls',
      Label : 'AI agents',
      Target: 'agentCalls/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Jobs',
      Label : 'Pipeline jobs',
      Target: 'jobs/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Deployments',
      Label : 'Deployments',
      Target: 'deployments/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'PullRequests',
      Label : 'Earlier pull requests',
      Target: 'pastPullRequests/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Decisions',
      Label : 'Decisions',
      Target: 'decisions/@UI.PresentationVariant'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'History',
      Label : 'History',
      Target: 'history/@UI.PresentationVariant'
    }
  ]
);

// What a person may do with a run now: by the state of the run and by their role.
annotate RunService.Runs actions {
  pause             @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canPause'}},
    Common.SideEffects     : {TargetEntities: [in]}
  );
  resume            @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canResume'}},
    Common.SideEffects     : {TargetEntities: [in]}
  );
  cancel            @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canCancel'}},
    Common.IsActionCritical,
    Common.SideEffects     : {TargetEntities: [in]}
  );
  retry             @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canRetry'}},
    Common.SideEffects     : {TargetEntities: [
      in,
      in.steps
    ]}
  );
  startStage        @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canStartStage'}},
    Common.SideEffects     : {TargetEntities: [
      in,
      in.steps,
      in.stages
    ]}
  );
  attachPullRequest @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canAttach'}},
    Common.SideEffects     : {TargetEntities: [
      in,
      in.pullRequest
    ]}
  )(
    number @title: 'Pull request'
    @Common.ValueListWithFixedValues
    @Common.ValueList: {
      Label         : 'Open pull requests',
      CollectionPath: 'OpenPullRequests',
      Parameters    : [
        {
          $Type            : 'Common.ValueListParameterIn',
          LocalDataProperty: in.project_ID,
          ValueListProperty: 'project'
        },
        {
          $Type            : 'Common.ValueListParameterInOut',
          LocalDataProperty: number,
          ValueListProperty: 'number'
        },
        {
          $Type            : 'Common.ValueListParameterDisplayOnly',
          ValueListProperty: 'branch'
        },
        {
          $Type            : 'Common.ValueListParameterDisplayOnly',
          ValueListProperty: 'author'
        }
      ]
    }
  );
  nameFeature       @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canName'}},
    Common.SideEffects     : {TargetEntities: [
      in,
      in.feature
    ]}
  )(
    feature @title: 'Feature, by its display id or key'
  );
  nameTransport     @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canName'}},
    Common.SideEffects     : {TargetEntities: [in]}
  )(
    request @title: 'Transport request',
    role    @title: 'System role: development or sandbox'
  );
  raiseCostLimit    @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canRaiseCost'}},
    Common.SideEffects     : {TargetEntities: [in]}
  )(
    limit @title: 'Most the run may cost, in US dollars'
  );
};

annotate RunService.start with (
  kind     @title: 'Kind: task or feature',
  workItem @title: 'Work item'  @Common.ValueList: {
    CollectionPath: 'WorkItems',
    Parameters    : [
      {
        $Type            : 'Common.ValueListParameterInOut',
        LocalDataProperty: workItem,
        ValueListProperty: 'ID'
      },
      {
        $Type            : 'Common.ValueListParameterOut',
        LocalDataProperty: kind,
        ValueListProperty: 'kind'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'displayId'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'type'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'project'
      }
    ]
  }
);

annotate RunService.WorkItems with {
  ID        @title: 'Key in Cloud ALM';
  kind      @title: 'Kind';
  displayId @title: 'Work item';
  type      @title: 'Type';
  project   @title: 'Project';
};

annotate RunService.Steps with {
  stage        @title: 'Stage';
  round        @title: 'Round';
  step         @title: 'Step';
  attempt      @title: 'Attempt';
  executor     @title: 'Carried out by';
  state        @title: 'State';
  checks       @title: 'Checks';
  summary      @title: 'Result';
  reason       @title: 'Why it failed';
  dispatchedAt @title: 'Asked for';
  startedAt    @title: 'Started';
  endedAt      @title: 'Ended';
};

annotate RunService.Steps with @(UI: {
  LineItem           : [
    {Value: stage},
    {Value: round},
    {Value: step},
    {Value: attempt},
    {Value: state},
    {Value: checks},
    {Value: summary},
    {Value: reason},
    {Value: executor},
    {Value: startedAt},
    {Value: endedAt}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: dispatchedAt}]
  }
});

annotate RunService.Stages with {
  stage        @title: 'Stage';
  round        @title: 'Round';
  state        @title: 'State';
  accountable  @title: 'Accountable';
  enteredAt    @title: 'Entered';
  leftAt       @title: 'Left';
  gateOpenedAt @title: 'Gate opened';
  gateDueAt    @title: 'Gate due';
};

annotate RunService.Stages with @(UI: {
  LineItem           : [
    {Value: stage},
    {Value: round},
    {Value: state},
    {Value: accountable},
    {Value: enteredAt},
    {Value: gateOpenedAt},
    {Value: gateDueAt},
    {Value: leftAt}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: enteredAt}]
  }
});

annotate RunService.Artifacts with {
  kind        @title: 'Kind';
  stage       @title: 'Stage';
  round       @title: 'Round';
  step        @title: 'Step';
  aiGenerated @title: 'Written by an AI agent';
  createdAt   @title: 'Created';
  hash        @title: 'Fingerprint';
  content     @title: 'Content'  @UI.MultiLineText;
};

annotate RunService.Artifacts with @(UI: {
  HeaderInfo         : {
    TypeName      : 'Result',
    TypeNamePlural: 'Results',
    Title         : {Value: kind},
    Description   : {Value: step}
  },
  LineItem           : [
    {Value: kind},
    {Value: stage},
    {Value: round},
    {Value: step},
    {Value: aiGenerated},
    {Value: createdAt}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: createdAt}]
  },
  Facets             : [
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'About',
      Label : 'About',
      Target: '@UI.FieldGroup#About'
    },
    {
      $Type : 'UI.ReferenceFacet',
      ID    : 'Content',
      Label : 'Content',
      Target: '@UI.FieldGroup#Content'
    }
  ],
  FieldGroup #About  : {Data: [
    {Value: kind},
    {Value: stage},
    {Value: round},
    {Value: step},
    {Value: aiGenerated},
    {Value: createdAt},
    {Value: hash}
  ]},
  FieldGroup #Content: {Data: [{Value: content}]}
});

annotate RunService.AgentCalls with {
  stage        @title: 'Stage';
  step         @title: 'Step';
  attempt      @title: 'Attempt';
  product      @title: 'Agent';
  model        @title: 'Model';
  outcome      @title: 'How it ended';
  reason       @title: 'Why';
  cost         @title: 'Cost in USD';
  costLimit    @title: 'Cost limit';
  inputTokens  @title: 'Tokens in';
  outputTokens @title: 'Tokens out';
  startedAt    @title: 'Started';
  endedAt      @title: 'Ended';
};

annotate RunService.AgentCalls with @(UI: {
  LineItem           : [
    {Value: stage},
    {Value: step},
    {Value: attempt},
    {Value: product},
    {Value: model},
    {Value: outcome},
    {Value: cost},
    {Value: inputTokens},
    {Value: outputTokens},
    {Value: startedAt},
    {Value: endedAt},
    {Value: reason}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: startedAt}]
  }
});

annotate RunService.RunnerJobs with {
  kind        @title: 'Kind';
  stage       @title: 'Stage';
  step        @title: 'Step';
  attempt     @title: 'Attempt';
  state       @title: 'State';
  branch      @title: 'Branch';
  pipelineRun @title: 'Run of the pipeline';
  commit      @title: 'Commit by ECF';
  startedAt   @title: 'Started';
  endedAt     @title: 'Ended';
  note        @title: 'Note';
};

annotate RunService.RunnerJobs with @(UI: {
  LineItem           : [
    {Value: kind},
    {Value: stage},
    {Value: step},
    {Value: attempt},
    {Value: state},
    {
      $Type: 'UI.DataFieldWithUrl',
      Value: pipelineRun,
      Url  : url
    },
    {Value: branch},
    {Value: commit},
    {Value: startedAt},
    {Value: endedAt},
    {Value: note}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: startedAt}]
  }
});

annotate RunService.Deployments with {
  system      @title: 'System';
  role        @title: 'Role';
  rootPackage @title: 'Package';
  commit      @title: 'Commit';
  outcome     @title: 'Deployment';
  checks      @title: 'Checks';
  transport   @title: 'Transport request';
  restores    @title: 'Restores the sandbox';
  startedAt   @title: 'Started';
  endedAt     @title: 'Ended';
};

annotate RunService.Deployments with @(UI: {
  LineItem           : [
    {Value: system},
    {Value: role},
    {Value: rootPackage},
    {Value: outcome},
    {Value: checks},
    {Value: restores},
    {Value: transport},
    {Value: commit},
    {Value: startedAt},
    {Value: endedAt}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: startedAt}]
  }
});

annotate RunService.Decisions with {
  stage    @title: 'Stage';
  round    @title: 'Round';
  outcome  @title: 'Decision';
  channel  @title: 'Where it was made';
  person   @title: 'By';
  revision @title: 'Commit or revision';
  comment  @title: 'Comment';
  time     @title: 'When';
};

annotate RunService.Decisions with @(UI: {
  LineItem           : [
    {Value: stage},
    {Value: round},
    {Value: outcome},
    {Value: person},
    {Value: channel},
    {Value: revision},
    {Value: comment},
    {Value: time}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: time}]
  }
});

annotate RunService.History with {
  sequence  @title: 'No.';
  time      @title: 'When';
  what      @title: 'What happened';
  stage     @title: 'Stage';
  round     @title: 'Round';
  step      @title: 'Step';
  actorKind @title: 'Kind of actor';
  actorId   @title: 'By';
  details   @title: 'Details';
};

annotate RunService.History with @(UI: {
  LineItem           : [
    {Value: sequence},
    {Value: time},
    {Value: what},
    {Value: stage},
    {Value: step},
    {Value: actorId},
    {Value: details}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: sequence}]
  }
});

annotate RunService.PullRequests with {
  number @title: 'Pull request';
  state  @title: 'State';
};

annotate RunService.RunFeatures with {
  displayId @title: 'Feature';
};

annotate RunService.PastPullRequests with {
  number    @title: 'Pull request';
  stage     @title: 'Stage';
  branch    @title: 'Branch';
  commit    @title: 'Commit';
  retiredAt @title: 'Set aside';
};

annotate RunService.PastPullRequests with @(UI: {
  LineItem           : [
    {
      $Type: 'UI.DataFieldWithUrl',
      Value: number,
      Url  : url
    },
    {Value: stage},
    {Value: branch},
    {Value: commit},
    {Value: retiredAt}
  ],
  PresentationVariant: {
    Visualizations: ['@UI.LineItem'],
    SortOrder     : [{Property: retiredAt}]
  }
});

// Requirements as the UI lists them (requirements D58; architecture, section 7.17).

annotate RunService.Requirements with {
  ID            @UI.Hidden;
  displayId     @title: 'Requirement';
  title         @title: 'Title';
  project       @title: 'Project'  @Common.Text: project.name  @Common.TextArrangement: #TextOnly;
  status        @UI.Hidden;
  subStatus     @UI.Hidden;
  approvalState @UI.Hidden;
  priority      @UI.Hidden;
  statusText    @title: 'Status';
  approvalText  @title: 'Approval';
  priorityText  @title: 'Priority';
  assignee      @title: 'Assignee';
  lastSeenAt    @title: 'Read from Cloud ALM';
  ecfState      @title: 'In ECF';
  ecfActivity   @title: 'With ECF activity';
  ecfOpen       @title: 'In work in ECF';
  runSince      @title: 'Since';
  runStage      @title: 'Stage';
  runStatus     @UI.Hidden;
  run           @UI.Hidden;
  ecfColour     @UI.Hidden;
  url           @UI.Hidden;
};

annotate RunService.Requirements with @(
  UI.HeaderInfo                          : {
    TypeName      : 'Requirement',
    TypeNamePlural: 'Requirements',
    Title         : {Value: displayId},
    Description   : {Value: title}
  },
  UI.SelectionFields                     : [
    project_ID,
    statusText,
    approvalText,
    ecfState
  ],
  UI.LineItem                            : [
    {
      Value             : displayId,
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@UI.Importance] : #High
    },
    {
      Value             : statusText,
      ![@UI.Importance] : #High
    },
    {
      Value             : approvalText,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : priorityText,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : ecfState,
      Criticality       : ecfColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : runSince,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : project_ID,
      ![@UI.Importance] : #Low
    }
  ],
  UI.SelectionPresentationVariant #ecf   : {
    Text               : 'With ECF activity',
    SelectionVariant   : {SelectOptions: [{
      PropertyName: ecfActivity,
      Ranges      : [{
        Sign  : #I,
        Option: #EQ,
        Low   : true
      }]
    }]},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem'],
      SortOrder     : [{
        Property  : runSince,
        Descending: true
      }]
    }
  },
  UI.SelectionPresentationVariant #all   : {
    Text               : 'All',
    SelectionVariant   : {SelectOptions: []},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem'],
      SortOrder     : [{
        Property  : displayId,
        Descending: true
      }]
    }
  }
);

annotate RunService.Requirements with {
  project @Common.ValueListWithFixedValues  @Common.ValueList: {
    CollectionPath: 'Projects',
    Parameters    : [
      {
        $Type            : 'Common.ValueListParameterInOut',
        LocalDataProperty: project_ID,
        ValueListProperty: 'ID'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'name'
      }
    ]
  };
};

annotate RunService.Projects with {
  ID   @title: 'Project'  @Common.Text: name  @Common.TextArrangement: #TextOnly;
  name @title: 'Name';
};

// Features as the UI lists them (requirements D58; architecture, section 7.17).

annotate RunService.Features with {
  ID           @UI.Hidden;
  displayId    @title: 'Feature';
  title        @title: 'Title';
  project      @title: 'Project'  @Common.Text: project.name  @Common.TextArrangement: #TextOnly;
  status       @UI.Hidden;
  priority     @UI.Hidden;
  statusText   @title: 'Status';
  priorityText @title: 'Priority';
  assignee     @title: 'Responsible';
  lastSeenAt   @title: 'Read from Cloud ALM';
  ecfState     @title: 'In ECF';
  ecfActivity  @title: 'With ECF activity';
  ecfOpen      @title: 'In work in ECF';
  runSince     @title: 'Since';
  runStage     @title: 'Stage';
  runStatus    @UI.Hidden;
  run          @UI.Hidden;
  ecfColour    @UI.Hidden;
  url          @UI.Hidden;
};

annotate RunService.Features with @(
  UI.HeaderInfo                        : {
    TypeName      : 'Feature',
    TypeNamePlural: 'Features',
    Title         : {Value: displayId},
    Description   : {Value: title}
  },
  UI.SelectionFields                   : [
    project_ID,
    statusText,
    ecfState
  ],
  UI.LineItem                          : [
    {
      Value             : displayId,
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@UI.Importance] : #High
    },
    {
      Value             : statusText,
      ![@UI.Importance] : #High
    },
    {
      Value             : priorityText,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : ecfState,
      Criticality       : ecfColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : runSince,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : project_ID,
      ![@UI.Importance] : #Low
    }
  ],
  UI.SelectionPresentationVariant #ecf : {
    Text               : 'With ECF activity',
    SelectionVariant   : {SelectOptions: [{
      PropertyName: ecfActivity,
      Ranges      : [{
        Sign  : #I,
        Option: #EQ,
        Low   : true
      }]
    }]},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem'],
      SortOrder     : [{
        Property  : runSince,
        Descending: true
      }]
    }
  },
  UI.SelectionPresentationVariant #all : {
    Text               : 'All',
    SelectionVariant   : {SelectOptions: []},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem'],
      SortOrder     : [{
        Property  : displayId,
        Descending: true
      }]
    }
  }
);

annotate RunService.Features with {
  project @Common.ValueListWithFixedValues  @Common.ValueList: {
    CollectionPath: 'Projects',
    Parameters    : [
      {
        $Type            : 'Common.ValueListParameterInOut',
        LocalDataProperty: project_ID,
        ValueListProperty: 'ID'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'name'
      }
    ]
  };
};

// The pull requests of ECF's runs.

annotate RunService.PullRequestList with {
  run          @UI.Hidden;
  number       @title: 'Pull request';
  repository   @title: 'Repository';
  branch       @title: 'Branch';
  url          @UI.Hidden;
  state        @UI.Hidden;
  stateText    @title: 'State';
  stateOrder   @UI.Hidden;
  stateColour  @UI.Hidden;
  commit       @title: 'Commit';
  attachedAt   @title: 'Attached';
  past         @UI.Hidden;
  displayId    @title: 'Work item';
  title        @title: 'Title';
  project      @title: 'Project'  @Common.Text: project.name  @Common.TextArrangement: #TextOnly;
  stage        @title: 'Stage of the run';
  checksText   @title: 'Checks of ECF';
  checksColour @UI.Hidden;
  asked        @title: 'What is asked';
  askedOf      @title: 'Of whom'  @Common.Text: askedOfText  @Common.TextArrangement: #TextOnly;
  askedOfText  @title: 'Of whom'  @UI.HiddenFilter;
  runUrl       @UI.Hidden;
};

annotate RunService.PullRequestList with @(
  UI.HeaderInfo                         : {
    TypeName      : 'Pull request',
    TypeNamePlural: 'Pull requests',
    Title         : {Value: number},
    Description   : {Value: title}
  },
  UI.SelectionFields                    : [
    project_ID,
    stateText,
    repository
  ],
  UI.LineItem                           : [
    {
      $Type             : 'UI.DataFieldWithUrl',
      Value             : number,
      Url               : url,
      ![@UI.Importance] : #High
    },
    {
      $Type             : 'UI.DataFieldWithUrl',
      Value             : displayId,
      Url               : runUrl,
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@UI.Importance] : #High
    },
    {
      Value             : stateText,
      Criticality       : stateColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : checksText,
      Criticality       : checksColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : asked,
      ![@UI.Importance] : #High
    },
    {
      Value             : askedOf,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : attachedAt,
      ![@UI.Importance] : #Medium
    },
    {
      Value             : repository,
      ![@UI.Importance] : #Low
    }
  ],
  UI.SelectionPresentationVariant #open : {
    Text               : 'Open',
    SelectionVariant   : {SelectOptions: [{
      PropertyName: state,
      Ranges      : [{
        Sign  : #I,
        Option: #EQ,
        Low   : 'open'
      }]
    }]},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem'],
      SortOrder     : [{
        Property  : attachedAt,
        Descending: true
      }]
    }
  },
  UI.SelectionPresentationVariant #all  : {
    Text               : 'All',
    SelectionVariant   : {SelectOptions: []},
    PresentationVariant: {
      Visualizations: ['@UI.LineItem'],
      SortOrder     : [
        {Property: stateOrder},
        {
          Property  : attachedAt,
          Descending: true
        }
      ]
    }
  }
);

annotate RunService.PullRequestList with {
  project @Common.ValueListWithFixedValues  @Common.ValueList: {
    CollectionPath: 'Projects',
    Parameters    : [
      {
        $Type            : 'Common.ValueListParameterInOut',
        LocalDataProperty: project_ID,
        ValueListProperty: 'ID'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'name'
      }
    ]
  };
};

// The open pull requests a person chooses from: the number with the title beside it.
annotate RunService.OpenPullRequests with {
  project @UI.Hidden;
  number  @title: 'Number'  @Common.Text: title  @Common.TextArrangement: #TextLast;
  title   @title: 'Title';
  branch  @title: 'Branch';
  author  @title: 'Opened by';
  draft   @title: 'Draft';
};
