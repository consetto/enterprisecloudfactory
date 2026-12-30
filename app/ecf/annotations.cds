using RunService from '../../srv/runs/run-service';

// How runs are shown in the UI (requirements UI-07, UI-08; architecture, section 7.16).

annotate RunService.Runs with {
  ID          @UI.Hidden;
  displayId   @title: 'Work item';
  title       @title: 'Title';
  kind        @title: 'Kind'  @Common.Text: kindText  @Common.TextArrangement: #TextOnly;
  kindText    @UI.Hidden;
  workItem    @title: 'Key in Cloud ALM';
  template    @title: 'Template';
  // Shown by its words, and filtered by them: the filter offers the words of the list below.
  status      @title: 'Status'  @Common.Text: statusText  @Common.TextArrangement: #TextOnly  @UI.HiddenFilter;
  statusText  @title: 'Status'  @Common.ValueListWithFixedValues  @Common.ValueList: {
    CollectionPath: 'RunStates',
    Parameters    : [{
      $Type            : 'Common.ValueListParameterInOut',
      LocalDataProperty: statusText,
      ValueListProperty: 'name'
    }]
  };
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
  endReason   @title: 'How it ended'  @Common.Text: endReasonText  @Common.TextArrangement: #TextOnly;
  endReasonText @UI.Hidden;
  endDetail   @title: 'Why it ended';
  waiting     @title: 'Waits for a person';
  forMe       @title: 'Waits for me';
  project     @title: 'Project'  @Common.Text: project.name  @Common.TextArrangement: #TextOnly
              @Common.ValueListWithFixedValues  @Common.ValueList: {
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
  costSpent    @UI.Hidden;
  costText     @title: 'Cost of its agents so far, in US dollars';
  costLimitNow @title: 'Most the run may cost, in US dollars';
  costLimit    @UI.Hidden;
  canRaiseCost @UI.Hidden;
  canContinueWithoutReview @UI.Hidden;
};

// What ECF fills for each read is in no table: the lists offer no filter and no sorting by it.
annotate RunService.Runs with @(
  Capabilities.FilterRestrictions: {NonFilterableProperties: [
    detail,
    dueAt,
    workItemUrl,
    canPause,
    canResume,
    canCancel,
    canRetry,
    canStartStage,
    canAttach,
    canName,
    hasChange,
    costSpent,
    costText,
    costLimitNow,
    canRaiseCost,
    canContinueWithoutReview
  ]},
  Capabilities.SortRestrictions  : {NonSortableProperties: [
    detail,
    dueAt,
    workItemUrl,
    forMe,
    canPause,
    canResume,
    canCancel,
    canRetry,
    canStartStage,
    canAttach,
    canName,
    hasChange,
    costSpent,
    costText,
    costLimitNow,
    canRaiseCost,
    canContinueWithoutReview
  ]}
);

annotate RunService.Requirements with @(
  Capabilities.FilterRestrictions: {NonFilterableProperties: [url]},
  Capabilities.SortRestrictions  : {NonSortableProperties: [url]}
);

annotate RunService.Features with @(
  Capabilities.FilterRestrictions: {NonFilterableProperties: [url]},
  Capabilities.SortRestrictions  : {NonSortableProperties: [url]}
);

annotate RunService.PullRequestList with @(
  Capabilities.FilterRestrictions: {NonFilterableProperties: [runUrl]},
  Capabilities.SortRestrictions  : {NonSortableProperties: [runUrl]}
);

annotate RunService.Runs with @(
  UI.HeaderInfo                    : {
    TypeName      : 'Run',
    TypeNamePlural: 'Runs',
    Title         : {Value: displayId},
    Description   : {Value: title}
  },
  UI.SelectionFields               : [
    statusText,
    template,
    project_ID
  ],
  // "Start a run" is an action of the list's own (manifest): it is shown to the roles that
  // may start one.
  // The widths of the columns are said here: UI5 would take them from the longest value a
  // field can hold, and then hide half of the columns on a screen of a notebook. What does not
  // fit on a narrow screen goes behind "Show Details", the columns of high importance last.
  UI.LineItem                      : [
    {
      Value             : displayId,
      ![@HTML5.CssDefaults]: {width: '6rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@HTML5.CssDefaults]: {width: '16rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : status,
      ![@HTML5.CssDefaults]: {width: '10rem'},
      Criticality       : statusColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : stage,
      ![@HTML5.CssDefaults]: {width: '8rem'}
    },
    {
      Value             : asked,
      ![@HTML5.CssDefaults]: {width: '12rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : template,
      ![@HTML5.CssDefaults]: {width: '8rem'}
    },
    {
      Value             : project_ID,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : startedAt,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    }
  ],
  // The work list: what is asked, of whom, since when.
  UI.LineItem #work                : [
    {
      Value             : displayId,
      ![@HTML5.CssDefaults]: {width: '6rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@HTML5.CssDefaults]: {width: '16rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : asked,
      ![@HTML5.CssDefaults]: {width: '12rem'},
      Criticality       : statusColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : detail,
      ![@HTML5.CssDefaults]: {width: '12rem'}
    },
    {
      Value             : stage,
      ![@HTML5.CssDefaults]: {width: '8rem'}
    },
    {
      Value             : since,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : dueAt,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : project_ID,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    }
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
    {Value: costText},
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
    // Offered only where a review failed because every model declined it, to who approves next.
    {
      $Type : 'UI.DataFieldForAction',
      Action: 'RunService.continueWithoutReview',
      ![@UI.Hidden]: {$edmJson: {$Not: {$Path: 'canContinueWithoutReview'}}},
      Label : 'Continue without the AI review'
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
    role    @title: 'System'
    @Common.ValueListWithFixedValues
    @Common.ValueList: {
      Label         : 'Systems of the project',
      CollectionPath: 'SystemRoles',
      Parameters    : [
        {
          $Type            : 'Common.ValueListParameterInOut',
          LocalDataProperty: role,
          ValueListProperty: 'code'
        },
        {
          $Type            : 'Common.ValueListParameterDisplayOnly',
          ValueListProperty: 'name'
        }
      ]
    }
  );
  raiseCostLimit    @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canRaiseCost'}},
    Common.SideEffects     : {TargetEntities: [in]}
  )(
    limit @title: 'Most the run may cost, in US dollars'
  );
  continueWithoutReview @(
    Core.OperationAvailable: {$edmJson: {$Path: 'in/canContinueWithoutReview'}},
    Common.SideEffects     : {TargetEntities: [
      in,
      in.steps
    ]}
  )(
    note @title: 'What you reviewed and what you found (shown in place of the AI review)'
         @UI.MultiLineText
         @mandatory
  );
};

annotate RunService.start with (
  kind     @title: 'Kind'
  @Common.ValueListWithFixedValues
  @Common.ValueList: {
    Label         : 'Kinds of work item',
    CollectionPath: 'WorkItemKinds',
    Parameters    : [
      {
        $Type            : 'Common.ValueListParameterInOut',
        LocalDataProperty: kind,
        ValueListProperty: 'code'
      },
      {
        $Type            : 'Common.ValueListParameterDisplayOnly',
        ValueListProperty: 'name'
      }
    ]
  },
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

// The fixed lists: a code is shown by its name.
annotate RunService.WorkItemKinds with {
  code @title: 'Kind'  @Common.Text: name  @Common.TextArrangement: #TextOnly;
  name @title: 'Kind';
};

annotate RunService.SystemRoles with {
  code @title: 'System'  @Common.Text: name  @Common.TextArrangement: #TextOnly;
  name @title: 'System';
};

annotate RunService.RunStates with {
  name @title: 'Status';
};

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
  state        @title: 'State'  @Common.Text: stateText  @Common.TextArrangement: #TextOnly;
  stateText    @UI.Hidden;
  checks       @title: 'Checks'  @Common.Text: checksText  @Common.TextArrangement: #TextOnly;
  checksText   @UI.Hidden;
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
  state        @title: 'State'  @Common.Text: stateText  @Common.TextArrangement: #TextOnly;
  stateText    @UI.Hidden;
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
  kind        @title: 'Kind'  @Common.Text: kindText  @Common.TextArrangement: #TextOnly;
  kindText    @UI.Hidden;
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
  outcome      @title: 'How it ended'  @Common.Text: outcomeText  @Common.TextArrangement: #TextOnly;
  outcomeText  @UI.Hidden;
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
  kind        @title: 'Kind'  @Common.Text: kindText  @Common.TextArrangement: #TextOnly;
  kindText    @UI.Hidden;
  stage       @title: 'Stage';
  step        @title: 'Step';
  attempt     @title: 'Attempt';
  state       @title: 'State'  @Common.Text: stateText  @Common.TextArrangement: #TextOnly;
  stateText   @UI.Hidden;
  branch      @title: 'Branch';
  pipelineRun @title: 'Run of the pipeline';
  stoppedAt   @title: 'Ended by the switch for all agents';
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
  role        @title: 'Role'  @Common.Text: roleText  @Common.TextArrangement: #TextOnly;
  roleText    @UI.Hidden;
  rootPackage @title: 'Package';
  commit      @title: 'Commit';
  outcome     @title: 'Deployment'  @Common.Text: outcomeText  @Common.TextArrangement: #TextOnly;
  outcomeText @UI.Hidden;
  checks      @title: 'Checks'  @Common.Text: checksText  @Common.TextArrangement: #TextOnly;
  checksText  @UI.Hidden;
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
  outcome  @title: 'Decision'  @Common.Text: outcomeText  @Common.TextArrangement: #TextOnly;
  outcomeText @UI.Hidden;
  channel  @title: 'Where it was made'  @Common.Text: channelText  @Common.TextArrangement: #TextOnly;
  channelText @UI.Hidden;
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
  what      @title: 'What happened'  @Common.Text: whatText  @Common.TextArrangement: #TextOnly;
  whatText  @UI.Hidden;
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
  number    @title: 'Pull request';
  state     @title: 'State'  @Common.Text: stateText  @Common.TextArrangement: #TextOnly;
  stateText @UI.Hidden;
  waitsFor  @UI.Hidden;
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
      ![@HTML5.CssDefaults]: {width: '6rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@HTML5.CssDefaults]: {width: '20rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : statusText,
      ![@HTML5.CssDefaults]: {width: '10rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : approvalText,
      ![@HTML5.CssDefaults]: {width: '9rem'}
    },
    {
      Value             : priorityText,
      ![@HTML5.CssDefaults]: {width: '7rem'}
    },
    {
      Value             : ecfState,
      ![@HTML5.CssDefaults]: {width: '11rem'},
      Criticality       : ecfColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : runSince,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : project_ID,
      ![@HTML5.CssDefaults]: {width: '10rem'}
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
  ecfState @Common.ValueListWithFixedValues  @Common.ValueList: {
    CollectionPath: 'RunStates',
    Parameters    : [{
      $Type            : 'Common.ValueListParameterInOut',
      LocalDataProperty: ecfState,
      ValueListProperty: 'name'
    }]
  };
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
  checkOutdated @title: 'Check outdated';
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
      ![@HTML5.CssDefaults]: {width: '6rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@HTML5.CssDefaults]: {width: '22rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : statusText,
      ![@HTML5.CssDefaults]: {width: '11rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : priorityText,
      ![@HTML5.CssDefaults]: {width: '7rem'}
    },
    {
      Value             : ecfState,
      ![@HTML5.CssDefaults]: {width: '11rem'},
      Criticality       : ecfColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : runSince,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : project_ID,
      ![@HTML5.CssDefaults]: {width: '10rem'}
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
  ecfState @Common.ValueListWithFixedValues  @Common.ValueList: {
    CollectionPath: 'RunStates',
    Parameters    : [{
      $Type            : 'Common.ValueListParameterInOut',
      LocalDataProperty: ecfState,
      ValueListProperty: 'name'
    }]
  };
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
      ![@HTML5.CssDefaults]: {width: '6rem'},
      Url               : url,
      ![@UI.Importance] : #High
    },
    {
      $Type             : 'UI.DataFieldWithUrl',
      Value             : displayId,
      ![@HTML5.CssDefaults]: {width: '6rem'},
      Url               : runUrl,
      ![@UI.Importance] : #High
    },
    {
      Value             : title,
      ![@HTML5.CssDefaults]: {width: '16rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : stateText,
      ![@HTML5.CssDefaults]: {width: '7rem'},
      Criticality       : stateColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : checksText,
      ![@HTML5.CssDefaults]: {width: '8rem'},
      Criticality       : checksColour,
      ![@UI.Importance] : #High
    },
    {
      Value             : asked,
      ![@HTML5.CssDefaults]: {width: '11rem'},
      ![@UI.Importance] : #High
    },
    {
      Value             : askedOf,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : attachedAt,
      ![@HTML5.CssDefaults]: {width: '10rem'}
    },
    {
      Value             : repository,
      ![@HTML5.CssDefaults]: {width: '10rem'}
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
