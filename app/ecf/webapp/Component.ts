import AppComponent from 'sap/fe/core/AppComponent';
import type JSONModel from 'sap/ui/model/json/JSONModel';
import type ODataModel from 'sap/ui/model/odata/v4/ODataModel';
import nav from './nav';
import person from './person';
import scope from './scope';

/** The roles that may start a run by hand (`start` of the run service). */
const STARTERS = ['RequirementEngineer', 'Developer'];

/**
 * The application: Fiori elements pages for the work list, the runs and a run, and pages of
 * ECF's own for the home page and the change of a run.
 *
 * @namespace ecf.ui
 */
export default class Component extends AppComponent {
  static metadata = { manifest: 'json' };

  init(): void {
    // Before the first page reads: the project the frame of the page is set to.
    (this.getModel() as ODataModel).changeHttpHeaders(scope.headers());
    super.init();
    nav.use(this);
    // What the pages show only to some roles. The backend decides what a person may do; this
    // keeps away what it would refuse.
    void person.roles().then((roles) => {
      (this.getModel('person') as JSONModel | undefined)?.setData({
        canStart: STARTERS.some((role) => roles.includes(role)),
      });
    });
  }
}
